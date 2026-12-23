/**
 * Text-to-speech for the WebUI.
 *
 * The endpoint is the standard OpenAI-compatible `POST /v1/audio/speech` shape, which is also what
 * llama.cpp's `llama-server`, Kokoro, openedai-speech and Unsloth's audio backend expose:
 *
 *   { model, input, voice, response_format, speed } -> raw audio bytes
 *
 * Optional voice cloning (Unsloth / Qwen3-TTS style): a reference audio (URL or local WAV path) is
 * uploaded once to `POST /api/inference/audio/inputs` on the same origin, its `input_id` is cached
 * in tts.json, and synthesis adds:
 *
 *   reference: { input_id }, reference_text, audio_options: { x_vector_only_mode }
 *
 * Config lives in the `tts` section of models.json (the same file nife reads for its catalog;
 * nife ignores unknown top-level sections), so the hub sync writes it together with the providers;
 * the old standalone `~/.nife/webui/tts.json` is adopted into it on first use and removed. The API
 * key stays on the bridge and never reaches the page. Env vars override the saved file:
 * NIFE_WEBUI_TTS_URL, NIFE_WEBUI_TTS_KEY (or NIFE_WEBUI_TTS_API_KEY), NIFE_WEBUI_TTS_MODEL,
 * NIFE_WEBUI_TTS_VOICE, NIFE_WEBUI_TTS_FORMAT, NIFE_WEBUI_TTS_SPEED, NIFE_WEBUI_TTS_REFERENCE_AUDIO,
 * NIFE_WEBUI_TTS_REFERENCE_TEXT.
 */
import { readFile, rm } from "node:fs/promises";
import { updateConfig } from "../config/store.ts";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import { getAgentDir } from "nife-coding-agent";

export interface StoredTtsConfig {
	url: string;
	apiKey: string;
	model: string;
	voice: string;
	format: string;
	speed: number;
	/** Reference audio for voice cloning: http(s) URL or a local audio file path. */
	referenceAudio: string;
	/** What the reference audio says, for cloning models that use it. */
	referenceText: string;
	/** Qwen3-TTS x_vector_only_mode flag, sent in audio_options when a reference is used. */
	xVectorOnlyMode: boolean;
	/** Cached `POST /api/inference/audio/inputs` id for referenceAudio (never edited by hand). */
	referenceInputId: string;
	/** Expiry timestamp returned by the upload endpoint; empty means no known expiry. */
	referenceExpiresAt: string;
}

export interface SynthesizedAudio {
	audio: Buffer;
	contentType: string;
}

const DEFAULT_CONFIG: StoredTtsConfig = {
	url: "",
	apiKey: "",
	model: "tts-1",
	voice: "alloy",
	format: "mp3",
	speed: 1,
	referenceAudio: "",
	referenceText: "",
	xVectorOnlyMode: true,
	referenceInputId: "",
	referenceExpiresAt: "",
};

const FORMATS = ["mp3", "wav", "opus", "flac", "aac"];

function textValue(value: unknown, max = 2000): string {
	return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function normalizeFormat(value: unknown): string {
	const format = textValue(value, 16).toLowerCase();
	return FORMATS.includes(format) ? format : "";
}

function normalizeSpeed(value: unknown): number | undefined {
	if (typeof value === "string" && !value.trim()) return undefined;
	const speed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
	if (!Number.isFinite(speed)) return undefined;
	return Math.min(4, Math.max(0.25, Math.round(speed * 100) / 100));
}

export async function loadTtsConfig(): Promise<StoredTtsConfig> {
	const root = await readModelsRoot();
	const migrated = await adoptLegacyTts(root);
	if (migrated) return migrated;
	return storedTtsConfig(root);
}

/** The config lives in models.json now; both paths resolve per call so tests can redirect them. */
function modelsFile(): string {
	return join(getAgentDir(), "models.json");
}

function legacyFile(): string {
	return join(dirname(getAgentDir()), "webui", "tts.json");
}

async function readModelsRoot(): Promise<Record<string, unknown>> {
	let raw: string;
	try {
		raw = await readFile(modelsFile(), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
		return parsed as Record<string, unknown>;
	} catch {
		throw new Error("无法读取 models.json，请检查文件格式。原文件已保留。");
	}
}

/** The stored tts section, with the same field rules the old file load used. */
function storedTtsConfig(root: Record<string, unknown>): StoredTtsConfig {
	const value = root.tts as Record<string, unknown> | undefined;
	if (value === undefined) return { ...DEFAULT_CONFIG };
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("models.json 的 tts 节必须是对象");
	return {
		url: textValue(value.url),
		apiKey: textValue(value.apiKey, 4000),
		// Explicit empty model/voice is kept: some local servers pick the resident model / default
		// speaker when the field is omitted, and a fresh file still gets the OpenAI defaults.
		model: "model" in value ? textValue(value.model, 200) : DEFAULT_CONFIG.model,
		voice: "voice" in value ? textValue(value.voice, 200) : DEFAULT_CONFIG.voice,
		format: normalizeFormat(value.format) || DEFAULT_CONFIG.format,
		speed: normalizeSpeed(value.speed) ?? DEFAULT_CONFIG.speed,
		referenceAudio: textValue(value.referenceAudio, 2000),
		referenceText: textValue(value.referenceText, 4000),
		xVectorOnlyMode: value.xVectorOnlyMode !== false,
		referenceInputId: textValue(value.referenceInputId, 200),
		referenceExpiresAt: textValue(value.referenceExpiresAt, 64),
	};
}

/** Put the tts section into models.json, keeping the file valid for nife when it was empty. */
async function writeTtsSection(value: StoredTtsConfig): Promise<void> {
	await updateConfig(modelsFile(), readModelsRoot, (current) => {
		if (current.tts !== undefined) return current;
		return { providers: {}, ...current, tts: value };
	});
}

/**
 * One-time adoption of the old standalone tts.json: when models.json has no tts section yet,
 * its content moves in and the legacy file is removed.
 */
async function adoptLegacyTts(root: Record<string, unknown>): Promise<StoredTtsConfig | null> {
	if (root.tts !== undefined) return null;
	const legacy = legacyFile();
	let raw: string;
	try {
		raw = await readFile(legacy, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("无法解析旧的 tts.json，未迁移。原文件已保留。");
	}
	const normalized = storedTtsConfig({ tts: (parsed ?? {}) as Record<string, unknown> });
	await writeTtsSection(normalized);
	await rm(legacy, { force: true });
	return normalized;
}

export async function saveTtsConfig(input: Record<string, unknown>, source?: StoredTtsConfig): Promise<StoredTtsConfig> {
	const root = await updateConfig(modelsFile(), readModelsRoot, (current) => ({
		providers: {},
		...current,
		tts: mergeTtsConfig(storedTtsConfig(current), input, source),
	}));
	return root.tts as StoredTtsConfig;
}

/** Validate and normalize a whole config (hub sync payload) from scratch. */
export function normalizeTtsConfig(input: Record<string, unknown>): StoredTtsConfig {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("TTS config must be a JSON object");
	const url = textValue(input.url);
	if (url && !/^https?:\/\//i.test(url)) throw new Error("endpoint must start with http:// or https://");
	const format = normalizeFormat(input.format);
	if (input.format !== undefined && !format) throw new Error(`format must be one of ${FORMATS.join(", ")}`);
	const speed = normalizeSpeed(input.speed);
	if (input.speed !== undefined && speed === undefined) throw new Error("speed must be a number between 0.25 and 4");
	return {
		url,
		apiKey: textValue(input.apiKey, 4000),
		model: "model" in input ? textValue(input.model, 200) : DEFAULT_CONFIG.model,
		voice: "voice" in input ? textValue(input.voice, 200) : DEFAULT_CONFIG.voice,
		format: format || DEFAULT_CONFIG.format,
		speed: speed ?? DEFAULT_CONFIG.speed,
		referenceAudio: textValue(input.referenceAudio, 2000),
		referenceText: textValue(input.referenceText, 4000),
		xVectorOnlyMode: input.xVectorOnlyMode !== false,
		referenceInputId: textValue(input.referenceInputId, 200),
		referenceExpiresAt: textValue(input.referenceExpiresAt, 64),
	};
}

function mergeTtsConfig(current: StoredTtsConfig, input: Record<string, unknown>, source?: StoredTtsConfig): StoredTtsConfig {
	// A slow upload must not overwrite a different reference selected in Settings.
	if (source && (current.url !== source.url || current.apiKey !== source.apiKey ||
		current.referenceAudio !== source.referenceAudio)) return current;
	const next: StoredTtsConfig = { ...current };
	if ("url" in input) {
		const url = textValue(input.url);
		if (url && !/^https?:\/\//i.test(url)) throw new Error("endpoint must start with http:// or https://");
		next.url = url;
	}
	if ("apiKey" in input) next.apiKey = textValue(input.apiKey, 4000);
	if (input.clearKey === true) next.apiKey = "";
	if ("model" in input) next.model = textValue(input.model, 200);
	if ("voice" in input) next.voice = textValue(input.voice, 200);
	if ("format" in input) {
		const format = normalizeFormat(input.format);
		if (!format) throw new Error(`format must be one of ${FORMATS.join(", ")}`);
		next.format = format;
	}
	if ("speed" in input) {
		const speed = normalizeSpeed(input.speed);
		if (speed === undefined) throw new Error("speed must be a number between 0.25 and 4");
		next.speed = speed;
	}
	let referenceChanged = current.url !== next.url || current.apiKey !== next.apiKey;
	if ("referenceAudio" in input) {
		const referenceAudio = textValue(input.referenceAudio, 2000);
		// A different reference has a different server input_id; forget the cached one.
		referenceChanged ||= referenceAudio !== next.referenceAudio;
		next.referenceAudio = referenceAudio;
	}
	if ("referenceText" in input) next.referenceText = textValue(input.referenceText, 4000);
	if ("xVectorOnlyMode" in input) next.xVectorOnlyMode = input.xVectorOnlyMode !== false;
	if (referenceChanged || input.clearReferenceInput === true) {
		next.referenceInputId = "";
		next.referenceExpiresAt = "";
	}
	// Internal cache writes carry referenceInputId/referenceExpiresAt; a reference change still wins.
	if ("referenceInputId" in input && !referenceChanged) {
		next.referenceInputId = textValue(input.referenceInputId, 200);
	}
	if ("referenceExpiresAt" in input && !referenceChanged) {
		next.referenceExpiresAt = textValue(input.referenceExpiresAt, 64);
	}
	return next;
}

function envValue(...names: string[]): string {
	for (const name of names) {
		const value = process.env[name];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return "";
}

export function resolveTtsConfig(stored: StoredTtsConfig): StoredTtsConfig {
	const envModel = envValue("NIFE_WEBUI_TTS_MODEL");
	const envVoice = envValue("NIFE_WEBUI_TTS_VOICE");
	const envReferenceAudio = envValue("NIFE_WEBUI_TTS_REFERENCE_AUDIO");
	const referenceAudio = envReferenceAudio || stored.referenceAudio;
	const url = envValue("NIFE_WEBUI_TTS_URL") || stored.url;
	const apiKey = envValue("NIFE_WEBUI_TTS_KEY", "NIFE_WEBUI_TTS_API_KEY") || stored.apiKey;
	const sameProvider = url === stored.url && apiKey === stored.apiKey;
	return {
		url,
		apiKey,
		model: envModel || stored.model,
		voice: envVoice || stored.voice,
		format: normalizeFormat(envValue("NIFE_WEBUI_TTS_FORMAT")) || stored.format || DEFAULT_CONFIG.format,
		speed: normalizeSpeed(envValue("NIFE_WEBUI_TTS_SPEED")) ?? stored.speed ?? DEFAULT_CONFIG.speed,
		referenceAudio,
		referenceText: envValue("NIFE_WEBUI_TTS_REFERENCE_TEXT") || stored.referenceText,
		xVectorOnlyMode: stored.xVectorOnlyMode,
		// A cached id only matches the audio it was uploaded from and must not be expired.
		referenceInputId: sameProvider ? referenceIdUsable(stored, referenceAudio) : "",
		referenceExpiresAt: sameProvider && referenceAudio === stored.referenceAudio ? stored.referenceExpiresAt : "",
	};
}

function referenceIdUsable(stored: StoredTtsConfig, referenceAudio: string): string {
	if (referenceAudio !== stored.referenceAudio) return "";
	const expires = stored.referenceExpiresAt ? Date.parse(stored.referenceExpiresAt) : NaN;
	if (Number.isFinite(expires) && expires <= Date.now() + 30_000) return "";
	return stored.referenceInputId;
}

export function publicTtsConfig(stored: StoredTtsConfig) {
	const effective = resolveTtsConfig(stored);
	const savedUrl = stored.url.trim();
	return {
		url: savedUrl,
		model: stored.model,
		voice: stored.voice,
		format: stored.format,
		speed: stored.speed,
		referenceAudio: stored.referenceAudio,
		referenceText: stored.referenceText,
		xVectorOnlyMode: stored.xVectorOnlyMode,
		referenceReady: Boolean(effective.referenceInputId),
		referenceExpiresAt: effective.referenceInputId ? effective.referenceExpiresAt : "",
		hasKey: Boolean(stored.apiKey.trim()),
		effective: {
			url: effective.url,
			hasKey: Boolean(effective.apiKey),
			fromEnv: Boolean(effective.url) && effective.url !== savedUrl,
		},
	};
}

/** Keys may be written as `$ENV_NAME`, matching the models.json convention. */
function secret(value: string): string {
	const raw = value.trim();
	if (!raw) return "";
	if (raw.startsWith("$") && raw.length > 1) return process.env[raw.slice(1)]?.trim() ?? "";
	return raw;
}

/**
 * Accepts a base URL (`http://host:8081`, `http://host:8081/v1`, `https://api.openai.com/v1`) or
 * the full `/v1/audio/speech` endpoint; the full path is what gets POSTed.
 */
export function speechUrl(raw: string): string {
	const url = new URL(raw);
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error("TTS endpoint must use http:// or https://");
	}
	const path = url.pathname.replace(/\/+$/, "");
	if (/\/audio\/speech$/i.test(path)) url.pathname = path;
	else if (/\/v1$/i.test(path)) url.pathname = `${path}/audio/speech`;
	else url.pathname = `${path}/v1/audio/speech`;
	return url.toString();
}

/** Same origin, fixed upload path used by Unsloth's audio backend for cloning references. */
function referenceUploadUrl(config: StoredTtsConfig): string {
	return new URL("/api/inference/audio/inputs", speechUrl(config.url)).toString();
}

function audioContentType(source: string): string {
	const extension = extname(source.split("?")[0]).toLowerCase();
	if (extension === ".mp3") return "audio/mpeg";
	if (extension === ".flac") return "audio/flac";
	if (extension === ".ogg" || extension === ".opus") return "audio/ogg";
	if (extension === ".m4a" || extension === ".aac") return "audio/aac";
	return "audio/wav";
}

async function loadReferenceAudio(source: string): Promise<{ bytes: Buffer; contentType: string }> {
	if (/^https?:\/\//i.test(source)) {
		let response: Awaited<ReturnType<typeof fetch>>;
		try {
			response = await fetch(source, { signal: AbortSignal.timeout(90_000) });
		} catch (error) {
			const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
			const detail = cause?.code || cause?.message || (error instanceof Error ? error.message : "network error");
			throw new Error(`could not download reference audio: ${detail}`);
		}
		if (!response.ok) throw new Error(`reference audio download failed (${response.status})`);
		const bytes = Buffer.from(await response.arrayBuffer());
		if (!bytes.length) throw new Error("reference audio is empty");
		return { bytes, contentType: audioContentType(source) };
	}
	let path = source;
	if (path === "~") path = homedir();
	else if (path.startsWith("~/") || path.startsWith("~\\")) path = join(homedir(), path.slice(2));
	let bytes: Buffer;
	try {
		bytes = await readFile(path);
	} catch (error) {
		throw new Error(`could not read reference audio ${path}: ${error instanceof Error ? error.message : "read failed"}`);
	}
	if (!bytes.length) throw new Error("reference audio is empty");
	return { bytes, contentType: audioContentType(path) };
}

/** Upload the configured reference once and return the server's `input_id` + expiry. */
export async function uploadTtsReference(config: StoredTtsConfig): Promise<{ id: string; expiresAt: string }> {
	if (!config.referenceAudio) throw new Error("reference audio is not configured");
	if (!config.url) throw new Error("TTS endpoint is not configured");
	const { bytes, contentType } = await loadReferenceAudio(config.referenceAudio);
	const headers: Record<string, string> = { "content-type": contentType };
	const key = secret(config.apiKey);
	if (key) headers.Authorization = `Bearer ${key}`;
	const endpoint = referenceUploadUrl(config);
	let response: Awaited<ReturnType<typeof fetch>>;
	try {
		response = await fetch(endpoint, {
			method: "POST",
			headers,
			body: new Uint8Array(bytes),
			signal: AbortSignal.timeout(120_000),
		});
	} catch (error) {
		const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
		const detail = cause?.code || cause?.message || (error instanceof Error ? error.message : "network error");
		throw new Error(`could not reach reference upload endpoint: ${detail}`);
	}
	const body = await response.text();
	if (!response.ok) {
		const snippet = body.trim().slice(0, 200);
		throw new Error(`reference upload failed (${response.status})${snippet ? `: ${snippet}` : ""}`);
	}
	let data: { id?: unknown; expires_at?: unknown };
	try {
		data = JSON.parse(body) as { id?: unknown; expires_at?: unknown };
	} catch {
		throw new Error("reference upload returned invalid JSON");
	}
	const id = typeof data?.id === "string" ? data.id.trim() : "";
	if (!id) throw new Error("reference upload returned no id");
	const expiresAt = typeof data?.expires_at === "string" ? data.expires_at.trim() : "";
	return { id, expiresAt };
}

function mimeForFormat(format: string): string {
	switch (format) {
		case "wav":
			return "audio/wav";
		case "opus":
			return "audio/ogg";
		case "flac":
			return "audio/flac";
		case "aac":
			return "audio/aac";
		default:
			return "audio/mpeg";
	}
}

/** Synthesize one utterance through the configured OpenAI-compatible speech endpoint. */
export async function synthesizeTts(config: StoredTtsConfig, text: string): Promise<SynthesizedAudio> {
	if (!config.url) throw new Error("TTS endpoint is not configured");
	const input = String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 2000);
	if (!input) throw new Error("text is empty");
	const endpoint = speechUrl(config.url);
	const format = normalizeFormat(config.format) || DEFAULT_CONFIG.format;
	const payload: Record<string, unknown> = {
		input,
		response_format: format,
	};
	const model = config.model.trim();
	if (model) payload.model = model;
	const voice = config.voice.trim();
	if (voice) payload.voice = voice;
	const speed = normalizeSpeed(config.speed);
	if (speed !== undefined && speed !== 1) payload.speed = speed;
	if (config.referenceInputId) {
		payload.reference = { input_id: config.referenceInputId };
		if (config.referenceText.trim()) payload.reference_text = config.referenceText.trim().slice(0, 4000);
		payload.audio_options = { x_vector_only_mode: config.xVectorOnlyMode !== false };
	}
	const headers: Record<string, string> = { "content-type": "application/json" };
	const key = secret(config.apiKey);
	if (key) headers.Authorization = `Bearer ${key}`;
	let response: Awaited<ReturnType<typeof fetch>>;
	try {
		response = await fetch(endpoint, {
			method: "POST",
			headers,
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(90_000),
		});
	} catch (error) {
		const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
		const detail = cause?.code || cause?.message || (error instanceof Error ? error.message : "network error");
		throw new Error(`could not reach TTS server: ${detail}`);
	}
	const body = Buffer.from(await response.arrayBuffer());
	if (!response.ok) {
		const snippet = body.toString("utf8").trim().slice(0, 200);
		throw new Error(`TTS server answered ${response.status}${snippet ? `: ${snippet}` : ""}`);
	}
	const contentType = (response.headers.get("content-type") || "").split(";")[0].trim();
	if (/json/i.test(contentType)) {
		const textBody = body.toString("utf8");
		let message = textBody.trim().slice(0, 160);
		try {
			const parsed = JSON.parse(textBody) as { error?: { message?: string } | string; message?: string };
			const nested = typeof parsed.error === "string" ? parsed.error : parsed.error?.message;
			message = nested || parsed.message || message;
		} catch {
			// keep the raw snippet
		}
		throw new Error(`TTS server returned an error: ${message}`);
	}
	if (!body.length) throw new Error("TTS server returned no audio");
	return { audio: body, contentType: contentType && contentType.startsWith("audio/") ? contentType : mimeForFormat(format) };
}
