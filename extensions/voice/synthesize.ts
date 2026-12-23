/**
 * The TTS synthesis orchestration, shared by the WebUI bridge's `/api/tts` endpoint and the agent
 * `tts` tool so both speak with the exact same behaviour: voice-library resolution, upstream staging
 * of a local reference, server-side reference upload where the clone mode needs it, and one
 * stale-reference retry. Neither caller re-implements any of it.
 *
 * The flow (identical to what the settings preview and the agent tool run):
 *   1. load + resolve the stored tts config; a missing endpoint is an error the caller maps to 409
 *   2. when the config carries no reference of its own, the active/default voice library entry supplies one
 *   3. a local reference with an enabled upstream S3 is pushed there once (fingerprint-cached) and
 *      the request carries its public URL, so the TTS server downloads it itself — but only while
 *      the `modelUrls` switch is on; by default the reference bytes reach the server through the
 *      bridge (upload or inline dialect) because many inference endpoints cannot fetch a URL
 *   4. "voice"/"input-id" clone modes upload the reference to the server once and cache its id
 *   5. synthesize; a reference that expired or went stale is re-uploaded and the call retried once
 */
import { createHash } from "node:crypto";
import { extname } from "node:path";
import { putObjectToUpstream, resolveUpstream, type S3Config, type S3UpstreamConfig } from "../files/s3.ts";
import {
	effectiveCloneMode,
	loadReferenceAudio,
	loadTtsConfig,
	localFileFingerprint,
	referenceCacheValid,
	resolveTtsConfig,
	saveTtsConfig,
	synthesizeTts,
	uploadTtsReference,
	voiceNameForReference,
	type StoredTtsConfig,
	type SynthesizedAudio,
} from "./tts.ts";
import { loadTtsVoices, resolveActiveVoice, resolveVoiceReference } from "./voices.ts";

/**
 * Push a local reference to the upstream object store once and hand back a config whose reference is
 * its public URL. Fingerprint-cached: an unchanged file reuses the URL, an edited one re-uploads with
 * a fresh `?v=` tag (the CDN staleness guard). A no-op unless the mode is "auto", the reference is a
 * local path, and an upstream is configured; callers pass a null upstream unless the `modelUrls`
 * switch is on.
 */
export async function stageReferenceForUpstream(
	upstream: S3UpstreamConfig | null,
	config: StoredTtsConfig,
	stored: StoredTtsConfig,
): Promise<StoredTtsConfig> {
	if (config.referenceMode !== "auto") return config;
	if (!config.referenceAudio || /^https?:\/\//i.test(config.referenceAudio)) return config;
	if (!upstream) return config;
	const fingerprint = await localFileFingerprint(config.referenceAudio);
	if (!fingerprint) return config;
	let url = config.referenceIdKind === "upstream" && config.referenceFingerprint === fingerprint ? config.referenceInputId : "";
	if (!url) {
		const { bytes } = await loadReferenceAudio(config.referenceAudio);
		const extension = extname(config.referenceAudio.split("?")[0]).toLowerCase();
		const key = `tts-ref/${voiceNameForReference(config.referenceAudio)}${/^\.[a-z0-9]{1,5}$/.test(extension) ? extension : ".bin"}`;
		const version = createHash("sha1").update(fingerprint).digest("hex").slice(0, 8);
		url = `${await putObjectToUpstream(upstream, key, bytes)}?v=${version}`;
		if (config.referenceAudio === stored.referenceAudio && config.url === stored.url && config.apiKey === stored.apiKey) {
			await saveTtsConfig({
				referenceInputId: url,
				referenceIdKind: "upstream",
				referenceFingerprint: fingerprint,
			}, config).catch(() => undefined);
		}
	}
	return { ...config, referenceMode: "url", referenceAudio: url };
}

/** A synthesis result plus the human name of the voice that spoke, when the library supplied one. */
export interface SynthesisResult extends SynthesizedAudio {
	voiceName?: string;
}

export interface SynthesizeOptions {
	/** The S3 store config; a local reference is staged to an upstream there only while `modelUrls` is on. */
	s3Config?: S3Config | null;
	/** Per-call overrides applied on top of the stored config; the bridge endpoint passes none. */
	format?: string;
	speed?: number;
	/** Speak with this reference (a locator or a voice-library entry the caller already resolved)
	 * instead of the active/default voice. Setting it also skips the library fallback. */
	referenceAudio?: string;
	referenceText?: string;
	/** Omit `voice` and every reference field so the TTS server picks a random speaker. */
	randomVoice?: boolean;
}

/**
 * Speak `text` with the configured endpoint and voice library. Throws when the endpoint is missing
 * (callers surface that as a configuration error) or when synthesis fails after the one retry.
 */
export async function synthesizeSpeech(text: string, options: SynthesizeOptions = {}): Promise<SynthesisResult> {
	let stored = await loadTtsConfig();
	let config = resolveTtsConfig(stored);
	if (!config.url) throw new Error("TTS endpoint is not configured (Settings → Voice)");
	// Per-call overrides win over the stored config; a reference override also skips the library fallback.
	if (options.format) config = { ...config, format: options.format };
	if (options.speed != null && Number.isFinite(options.speed)) config = { ...config, speed: options.speed };
	if (options.referenceAudio) config = { ...config, referenceAudio: options.referenceAudio, referenceText: options.referenceText ?? "" };
	const voices = await loadTtsVoices();
	// Random generation omits voice + every reference field so the server picks a fresh speaker.
	// An explicit per-call reference always wins over the library random mode.
	const randomVoice = options.randomVoice === true || (voices.random === true && !config.referenceAudio);
	if (randomVoice) {
		config = {
			...config,
			voice: "",
			referenceAudio: "",
			referenceText: "",
			referenceInputId: "",
			referenceExpiresAt: "",
			referenceIdKind: "",
			referenceFingerprint: "",
		};
	}
	const activeVoice = randomVoice ? null : resolveActiveVoice(voices);
	// Voice library: when the config carries no reference of its own, the active/default voice supplies one.
	const voiceRef = randomVoice ? null : resolveVoiceReference(voices, config.referenceAudio);
	if (voiceRef) config = { ...config, referenceAudio: voiceRef.refAudio, referenceText: voiceRef.refText };
	// Auto-composed cloning: a local reference with an active upstream S3 is pushed there once —
	// only while the modelUrls switch is on, so the default keeps the bytes inside the request.
	const upstream = options.s3Config?.enabled && options.s3Config.modelUrls ? resolveUpstream(options.s3Config) : null;
	config = await stageReferenceForUpstream(upstream, config, stored);
	// Voice cloning: get the reference to the server once and cache its id in models.json.
	const cloneMode = await effectiveCloneMode(config);
	const rememberUpload = async (uploaded: { id: string; expiresAt: string; kind: "voice" | "input-id" }) => {
		const fingerprint = await localFileFingerprint(config.referenceAudio);
		config = {
			...config,
			referenceInputId: uploaded.id,
			referenceExpiresAt: uploaded.expiresAt,
			referenceIdKind: uploaded.kind,
			referenceFingerprint: fingerprint,
		};
		if (config.referenceAudio === stored.referenceAudio && config.url === stored.url && config.apiKey === stored.apiKey) {
			stored = await saveTtsConfig({
				referenceInputId: uploaded.id,
				referenceExpiresAt: uploaded.expiresAt,
				referenceIdKind: uploaded.kind,
				referenceFingerprint: fingerprint,
			}, config).catch(() => stored);
		}
	};
	if ((cloneMode === "voice" || cloneMode === "input-id") && !(await referenceCacheValid(config, cloneMode))) {
		await rememberUpload(await uploadTtsReference(config, cloneMode));
	}
	let result;
	try {
		result = await synthesizeTts(config, text);
	} catch (error) {
		const message = error instanceof Error ? error.message : "TTS failed";
		// A cached reference can expire, be dropped by the server, or go stale with the local file;
		// re-upload once and retry.
		const staleReference = Boolean(config.referenceAudio) && (cloneMode === "voice" || cloneMode === "input-id")
			&& /reference|input|expired|not found|unknown voice|404|410/i.test(message);
		if (!staleReference) throw error;
		await rememberUpload(await uploadTtsReference(config, cloneMode));
		result = await synthesizeTts(config, text);
	}
	return { ...result, voiceName: randomVoice ? "随机音色" : voiceRef ? activeVoice?.name : undefined };
}