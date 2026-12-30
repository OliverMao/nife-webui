/**
 * Text-to-speech for the WebUI.
 *
 * The endpoint is the standard OpenAI-compatible `POST /v1/audio/speech` shape, which is also what
 * llama.cpp's `llama-server`, Kokoro, openedai-speech and Unsloth's audio backend expose:
 *
 *   { model, input, voice, response_format, speed } -> raw audio bytes
 *
 * Optional voice cloning. A reference audio (URL or local file path) reaches the server in one of
 * three dialects, selected by `referenceMode` (default "auto"):
 *
 *   - "voice": vLLM-Omni (Fish Audio Drama 3, Fish Speech S2 Pro, …). The reference is uploaded
 *     once to `POST /v1/audio/voices` (multipart: audio_sample, name, consent, ref_text) and the
 *     returned voice name is cached; synthesis then sends `voice: <name>` (+ `ref_text`). Voices
 *     persist server-side across restarts (SPEAKER_SAMPLES_DIR).
 *   - "inline": the reference bytes go with every request as a `data:` URL in `ref_audio` (+
 *     `ref_text`); nothing is cached or uploaded ahead of time.
 *   - "url": the reference is already an http(s) locator (e.g. one from the bridge's S3 file
 *     store); it rides as `ref_audio` unchanged and the TTS server downloads it itself.
 *   - "input-id": the legacy Unsloth / Qwen3-TTS style. Upload once to `POST
 *     /api/inference/audio/inputs`, cache the `input_id`, synthesis adds
 *     `reference: { input_id }`, `reference_text`, `audio_options: { x_vector_only_mode }`.
 *   - "auto": an http(s) referenceAudio selects "url" (the TTS server downloads it itself); a
 *     local referenceAudio with an active upstream S3 store is pushed there by the bridge first
 *     (fingerprint-cached) and then also rides as a URL — the whole step is transparent. Otherwise
 *     probe `GET /v1/audio/voices` once per origin: a vLLM-Omni answer selects "voice", anything
 *     else keeps the legacy "input-id" flow. A cached id keeps the dialect it was uploaded with
 *     (`referenceIdKind`), so no probe is needed after the first upload.
 *
 * Local reference files are fingerprinted (mtime + size) at upload time; editing the file in place
 * invalidates the cached id and the next synthesis re-uploads it.
 *
 * Config lives in the `tts` section of models.json (the same file nife reads for its catalog;
 * nife ignores unknown top-level sections), so the hub sync writes it together with the providers;
 * the old standalone `~/.nife/webui/tts.json` is adopted into it on first use and removed. The API
 * key stays on the bridge and never reaches the page. Env vars override the saved file:
 * NIFE_WEBUI_TTS_URL, NIFE_WEBUI_TTS_KEY (or NIFE_WEBUI_TTS_API_KEY), NIFE_WEBUI_TTS_MODEL,
 * NIFE_WEBUI_TTS_VOICE, NIFE_WEBUI_TTS_FORMAT, NIFE_WEBUI_TTS_SPEED, NIFE_WEBUI_TTS_MAX_NEW_TOKENS,
 * NIFE_WEBUI_TTS_REFERENCE_AUDIO, NIFE_WEBUI_TTS_REFERENCE_TEXT, NIFE_WEBUI_TTS_REFERENCE_MODE.
 */
import { createHash } from "node:crypto";
import { readFile, rm, stat } from "node:fs/promises";
import { updateConfig } from "../config/store.ts";
import { homedir } from "node:os";
import { dirname, extname, join, win32 } from "node:path";
import { getAgentDir } from "nife-coding-agent";

export interface StoredTtsConfig {
	url: string;
	apiKey: string;
	model: string;
	voice: string;
	format: string;
	speed: number;
	/** Upper bound on generated audio frames; 0 leaves the server default. Drama 3 uses ~21.5 frames/s. */
	maxNewTokens: number;
	/** Stream the reply as SSE PCM deltas (Drama-3 / vLLM-Omni). Keeps the connection alive so a
	 * slow generation never trips a gateway's origin timeout (e.g. a 524); the clip is rewrapped WAV. */
	stream: boolean;
	/** Reference audio for voice cloning: http(s) URL or a local audio file path. */
	referenceAudio: string;
	/** What the reference audio says, for cloning models that use it. */
	referenceText: string;
	/** Qwen3-TTS x_vector_only_mode flag, sent in audio_options when a reference is used. */
	xVectorOnlyMode: boolean;
	/** Cached upload id for referenceAudio: an Unsloth `input_id` or a vLLM-Omni voice name. */
	referenceInputId: string;
	/** Expiry timestamp returned by the upload endpoint; empty means no known expiry. */
	referenceExpiresAt: string;
	/** How the reference reaches the server: auto | voice | url | inline | input-id. */
	referenceMode: string;
	/** Dialect the cached referenceInputId belongs to: "" | "voice" | "upstream" | "input-id" (internal). */
	referenceIdKind: string;
	/** mtime + size of referenceAudio at upload time; in-place edits invalidate the cache. */
	referenceFingerprint: string;
}

/** What a synthesis request actually carries for the reference, after mode resolution. */
export type CloneMode = "" | "voice" | "url" | "inline" | "input-id";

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
	maxNewTokens: 2048,
	stream: false,
	referenceAudio: "",
	referenceText: "",
	xVectorOnlyMode: true,
	referenceInputId: "",
	referenceExpiresAt: "",
	referenceMode: "auto",
	referenceIdKind: "",
	referenceFingerprint: "",
};

const FORMATS = ["mp3", "wav", "opus", "flac", "aac"];
const REFERENCE_MODES = ["auto", "voice", "url", "inline", "input-id"];

function textValue(value: unknown, max = 2000): string {
	return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function normalizeReferenceMode(value: unknown): string {
	const mode = textValue(value, 32).toLowerCase();
	return REFERENCE_MODES.includes(mode) ? mode : "";
}

function normalizeReferenceIdKind(value: unknown): string {
	const kind = textValue(value, 16);
	return kind === "voice" || kind === "upstream" || kind === "input-id" ? kind : "";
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

const MAX_NEW_TOKENS_LIMIT = 32768;

function normalizeMaxNewTokens(value: unknown): number | undefined {
	if (typeof value === "string" && !value.trim()) return undefined;
	const tokens = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
	if (!Number.isFinite(tokens) || !Number.isInteger(tokens) || tokens < 0 || tokens > MAX_NEW_TOKENS_LIMIT) return undefined;
	return tokens;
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
		maxNewTokens: normalizeMaxNewTokens(value.maxNewTokens) ?? DEFAULT_CONFIG.maxNewTokens,
		stream: value.stream === true,
		referenceAudio: textValue(value.referenceAudio, 2000),
		referenceText: textValue(value.referenceText, 4000),
		xVectorOnlyMode: value.xVectorOnlyMode !== false,
		referenceInputId: textValue(value.referenceInputId, 200),
		referenceExpiresAt: textValue(value.referenceExpiresAt, 64),
		referenceMode: normalizeReferenceMode(value.referenceMode) || DEFAULT_CONFIG.referenceMode,
		referenceIdKind: normalizeReferenceIdKind(value.referenceIdKind),
		referenceFingerprint: textValue(value.referenceFingerprint, 64),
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
	const maxNewTokens = normalizeMaxNewTokens(input.maxNewTokens);
	if (input.maxNewTokens !== undefined && maxNewTokens === undefined) {
		throw new Error(`maxNewTokens must be an integer between 0 and ${MAX_NEW_TOKENS_LIMIT}`);
	}
	const referenceMode = normalizeReferenceMode(input.referenceMode);
	if (input.referenceMode !== undefined && !referenceMode) {
		throw new Error(`referenceMode must be one of ${REFERENCE_MODES.join(", ")}`);
	}
	return {
		url,
		apiKey: textValue(input.apiKey, 4000),
		model: "model" in input ? textValue(input.model, 200) : DEFAULT_CONFIG.model,
		voice: "voice" in input ? textValue(input.voice, 200) : DEFAULT_CONFIG.voice,
		format: format || DEFAULT_CONFIG.format,
		speed: speed ?? DEFAULT_CONFIG.speed,
		maxNewTokens: maxNewTokens ?? DEFAULT_CONFIG.maxNewTokens,
		stream: input.stream === true,
		referenceAudio: textValue(input.referenceAudio, 2000),
		referenceText: textValue(input.referenceText, 4000),
		xVectorOnlyMode: input.xVectorOnlyMode !== false,
		referenceInputId: textValue(input.referenceInputId, 200),
		referenceExpiresAt: textValue(input.referenceExpiresAt, 64),
		referenceMode: referenceMode || DEFAULT_CONFIG.referenceMode,
		referenceIdKind: normalizeReferenceIdKind(input.referenceIdKind),
		referenceFingerprint: textValue(input.referenceFingerprint, 64),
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
	if ("maxNewTokens" in input) {
		const tokens = normalizeMaxNewTokens(input.maxNewTokens);
		if (tokens === undefined) throw new Error(`maxNewTokens must be an integer between 0 and ${MAX_NEW_TOKENS_LIMIT}`);
		next.maxNewTokens = tokens;
	}
	if ("stream" in input) next.stream = input.stream === true;
	let referenceChanged = current.url !== next.url || current.apiKey !== next.apiKey;
	if ("referenceAudio" in input) {
		const referenceAudio = textValue(input.referenceAudio, 2000);
		// A different reference has a different server input_id; forget the cached one.
		referenceChanged ||= referenceAudio !== next.referenceAudio;
		next.referenceAudio = referenceAudio;
	}
	if ("referenceText" in input) next.referenceText = textValue(input.referenceText, 4000);
	if ("xVectorOnlyMode" in input) next.xVectorOnlyMode = input.xVectorOnlyMode !== false;
	if ("referenceMode" in input) {
		const mode = normalizeReferenceMode(input.referenceMode);
		if (!mode) throw new Error(`referenceMode must be one of ${REFERENCE_MODES.join(", ")}`);
		next.referenceMode = mode;
	}
	if (referenceChanged || input.clearReferenceInput === true) {
		next.referenceInputId = "";
		next.referenceExpiresAt = "";
		next.referenceIdKind = "";
		next.referenceFingerprint = "";
	}
	// Internal cache writes carry the id, its dialect and the file fingerprint; a reference
	// change still wins over all of them.
	if ("referenceInputId" in input && !referenceChanged) {
		next.referenceInputId = textValue(input.referenceInputId, 200);
	}
	if ("referenceExpiresAt" in input && !referenceChanged) {
		next.referenceExpiresAt = textValue(input.referenceExpiresAt, 64);
	}
	if ("referenceIdKind" in input && !referenceChanged) {
		next.referenceIdKind = normalizeReferenceIdKind(input.referenceIdKind);
	}
	if ("referenceFingerprint" in input && !referenceChanged) {
		next.referenceFingerprint = textValue(input.referenceFingerprint, 64);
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
	const envReferenceMode = envValue("NIFE_WEBUI_TTS_REFERENCE_MODE");
	const envStream = envValue("NIFE_WEBUI_TTS_STREAM").trim().toLowerCase();
	const envMaxNewTokens = normalizeMaxNewTokens(envValue("NIFE_WEBUI_TTS_MAX_NEW_TOKENS"));
	const referenceAudio = envReferenceAudio || stored.referenceAudio;
	const url = envValue("NIFE_WEBUI_TTS_URL") || stored.url;
	const apiKey = envValue("NIFE_WEBUI_TTS_KEY", "NIFE_WEBUI_TTS_API_KEY") || stored.apiKey;
	const sameProvider = url === stored.url && apiKey === stored.apiKey;
	const usableId = sameProvider ? referenceIdUsable(stored, referenceAudio) : "";
	return {
		url,
		apiKey,
		model: envModel || stored.model,
		voice: envVoice || stored.voice,
		format: normalizeFormat(envValue("NIFE_WEBUI_TTS_FORMAT")) || stored.format || DEFAULT_CONFIG.format,
		speed: normalizeSpeed(envValue("NIFE_WEBUI_TTS_SPEED")) ?? stored.speed ?? DEFAULT_CONFIG.speed,
		maxNewTokens: envMaxNewTokens ?? normalizeMaxNewTokens(stored.maxNewTokens) ?? DEFAULT_CONFIG.maxNewTokens,
		stream: envStream ? !(envStream === "0" || envStream === "false") : stored.stream,
		referenceAudio,
		referenceText: envValue("NIFE_WEBUI_TTS_REFERENCE_TEXT") || stored.referenceText,
		xVectorOnlyMode: stored.xVectorOnlyMode,
		// A cached id only matches the audio it was uploaded from and must not be expired.
		referenceInputId: usableId,
		referenceExpiresAt: sameProvider && referenceAudio === stored.referenceAudio ? stored.referenceExpiresAt : "",
		referenceMode: normalizeReferenceMode(envReferenceMode) || stored.referenceMode || DEFAULT_CONFIG.referenceMode,
		referenceIdKind: usableId ? stored.referenceIdKind : "",
		referenceFingerprint: sameProvider && referenceAudio === stored.referenceAudio ? stored.referenceFingerprint : "",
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
		maxNewTokens: stored.maxNewTokens,
		stream: stored.stream,
		referenceAudio: stored.referenceAudio,
		referenceText: stored.referenceText,
		xVectorOnlyMode: stored.xVectorOnlyMode,
		referenceMode: stored.referenceMode || DEFAULT_CONFIG.referenceMode,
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
	const raw = (value ?? "").trim();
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

/** The model-list endpoint matching `speechUrl`: `{base}/models`, whatever shape the base took. */
export function modelsUrl(raw: string): string {
	const url = new URL(raw);
	if (url.protocol !== "http:" && url.protocol !== "https:")
		throw new Error("TTS endpoint must use http:// or https://");
	const path = url.pathname.replace(/\/+$/, "");
	if (/\/audio\/speech$/i.test(path)) url.pathname = `${path.slice(0, -"/audio/speech".length)}/models`;
	else if (/\/models$/i.test(path)) { /* already the models endpoint */ }
	else if (/\/v1$/i.test(path)) url.pathname = `${path}/models`;
	else url.pathname = `${path}/v1/models`;
	return url.toString();
}

/**
 * The model ids the configured endpoint serves (`GET {base}/models`, OpenAI `{data:[{id}]}` shape,
 * a bare array also tolerated). Fills the settings model dropdown; a backend without the route is
 * the caller's to swallow, so this only throws on a transport/HTTP failure.
 */
export async function listTtsModels(config: StoredTtsConfig): Promise<string[]> {
	if (!config.url) throw new Error("TTS endpoint is not configured");
	const headers: Record<string, string> = { accept: "application/json" };
	const key = secret(config.apiKey);
	if (key) headers.Authorization = `Bearer ${key}`;
	const response = await fetch(modelsUrl(config.url), { headers, signal: AbortSignal.timeout(15_000) });
	if (!response.ok) throw new Error(`model list answered ${response.status}`);
	const json = (await response.json().catch(() => null)) as { data?: unknown } | unknown[] | null;
	const rows: unknown[] = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : [];
	const ids = rows
		.map((row) => (typeof row === "string" ? row : row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string" ? (row as { id: string }).id : ""))
		.filter((id) => id.trim() !== "");
	return [...new Set(ids)];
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

/** Expand a leading `~` in a reference locator to the home directory. */
function resolveReferencePath(source: string): string {
	if (source === "~") return homedir();
	if (source.startsWith("~/") || source.startsWith("~\\")) return join(homedir(), source.slice(2));
	return source;
}

/**
 * "mtime:size" of a local reference file, or "" for URLs and unreadable paths. Stored at upload
 * time so an in-place edit of the file invalidates the cached upload on the next synthesis.
 */
export async function localFileFingerprint(source: string): Promise<string> {
	if (!source || /^https?:\/\//i.test(source)) return "";
	try {
		const stats = await stat(resolveReferencePath(source));
		if (!stats.isFile()) return "";
		return `${stats.mtimeMs}:${stats.size}`;
	} catch {
		return "";
	}
}

// win32.basename understands both separators, including mixed paths on non-Windows hosts.
function referenceFileName(source: string): string {
	const path = /^https?:\/\//i.test(source) ? new URL(source).pathname : source;
	return win32.basename(path);
}

/**
 * A stable vLLM-Omni voice name for a reference locator: a slug of its file name plus a short
 * hash of the full locator, so two references sharing a basename do not collide while the same
 * locator always maps to the same (overwritten) voice.
 */
export function voiceNameForReference(source: string): string {
	const base = referenceFileName(source).replace(/\.[^.\\/]+$/, "");
	const slug = base.replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "").slice(0, 48).toLowerCase() || "reference";
	const hash = createHash("sha1").update(source).digest("hex").slice(0, 8);
	return `nife-${slug}-${hash}`;
}

/** `GET /v1/audio/voices` answers only a vLLM-Omni speech server; results cache per origin. */
const omniVoiceProbe = new Map<string, { at: number; value: boolean }>();
const OMNI_PROBE_TTL_MS = 600_000;

async function probeOmniVoiceApi(config: StoredTtsConfig): Promise<boolean> {
	let endpoint: string;
	let origin: string;
	try {
		const speech = new URL(speechUrl(config.url));
		origin = speech.origin;
		endpoint = new URL("/v1/audio/voices", speech).toString();
	} catch {
		return false;
	}
	const hit = omniVoiceProbe.get(origin);
	if (hit && Date.now() - hit.at < OMNI_PROBE_TTL_MS) return hit.value;
	let value: boolean;
	try {
		const headers: Record<string, string> = {};
		const key = secret(config.apiKey);
		if (key) headers.Authorization = `Bearer ${key}`;
		const response = await fetch(endpoint, { headers, signal: AbortSignal.timeout(10_000) });
		if (!response.ok || !/json/i.test(response.headers.get("content-type") || "")) {
			value = false;
		}
		else {
			const data = JSON.parse(await response.text()) as { voices?: unknown; uploaded_voices?: unknown };
			value = Array.isArray(data?.voices) || Array.isArray(data?.uploaded_voices);
		}
	} catch {
		// A network failure says nothing about the dialect; do not poison the cache with it.
		return false;
	}
	omniVoiceProbe.set(origin, { at: Date.now(), value });
	return value;
}

/**
 * The dialect a synthesis request should carry for the configured reference: "" when there is
 * nothing to send. An explicit mode wins; "auto" prefers an http(s) locator the server can fetch
 * itself, trusts the dialect recorded with a cached id, and otherwise lets the server's voice API
 * decide.
 */
export async function effectiveCloneMode(config: StoredTtsConfig): Promise<CloneMode> {
	const explicit = normalizeReferenceMode(config.referenceMode);
	if (explicit === "inline") return config.referenceAudio ? "inline" : "";
	if (explicit === "url") return /^https?:\/\//i.test(config.referenceAudio) ? "url" : "";
	if (explicit === "voice" || explicit === "input-id") {
		if (config.referenceInputId && (!config.referenceIdKind || config.referenceIdKind === explicit)) return explicit;
		return config.referenceAudio ? explicit : "";
	}
	if (!config.referenceAudio && !config.referenceInputId) return "";
	// auto: a locator the TTS server can fetch on its own beats downloading it through the bridge.
	if (/^https?:\/\//i.test(config.referenceAudio)) return "url";
	if (config.referenceInputId) {
		if (config.referenceIdKind === "voice" || config.referenceIdKind === "input-id") return config.referenceIdKind;
		// A legacy cached id has no recorded dialect; let the server decide when possible.
		if (!config.referenceAudio) return "input-id";
	}
	return (await probeOmniVoiceApi(config)) ? "voice" : "input-id";
}

/** Whether the cached upload id can be used as-is for this config under the resolved mode. */
export async function referenceCacheValid(config: StoredTtsConfig, mode: CloneMode): Promise<boolean> {
	if (!config.referenceInputId) return false;
	if (mode === "voice" && config.referenceIdKind !== "voice") return false;
	if (mode === "input-id" && config.referenceIdKind && config.referenceIdKind !== "input-id") return false;
	// Pre-1.0.1 voice IDs could include Windows directories. Invalidate our
	// generated IDs for the same locator, but keep opaque IDs set by the server.
	if (mode === "voice" && config.referenceAudio?.includes("\\")) {
		const name = voiceNameForReference(config.referenceAudio);
		const id = config.referenceInputId;
		const suffix = name.slice(name.lastIndexOf("-"));
		if (id.startsWith("nife-") && id.endsWith(suffix) && id !== name) return false;
	}
	const current = await localFileFingerprint(config.referenceAudio);
	if (current && config.referenceFingerprint && current !== config.referenceFingerprint) return false;
	return true;
}

/** Reads the configured reference (URL or local file) into memory; shared with the S3 staging flow. */
export async function loadReferenceAudio(source: string): Promise<{ bytes: Buffer; contentType: string }> {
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
	let path = resolveReferencePath(source);
	let bytes: Buffer;
	try {
		bytes = await readFile(path);
	} catch (error) {
		throw new Error(`could not read reference audio ${path}: ${error instanceof Error ? error.message : "read failed"}`);
	}
	if (!bytes.length) throw new Error("reference audio is empty");
	return { bytes, contentType: audioContentType(path) };
}

/** Upload the configured reference once; the returned id is a voice name or an input_id. */
export async function uploadTtsReference(
	config: StoredTtsConfig,
	mode?: CloneMode,
): Promise<{ id: string; expiresAt: string; kind: "voice" | "input-id" }> {
	const effective = mode && mode !== "inline" && mode !== "url" ? mode : await effectiveCloneMode(config);
	if (effective === "voice") return uploadVoiceReference(config);
	if (effective === "inline" || effective === "url") throw new Error("this reference mode does not upload");
	return uploadInputIdReference(config);
}

/** vLLM-Omni: `POST /v1/audio/voices` multipart upload; the voice persists server-side. */
async function uploadVoiceReference(config: StoredTtsConfig): Promise<{ id: string; expiresAt: string; kind: "voice" }> {
	if (!config.referenceAudio) throw new Error("reference audio is not configured");
	if (!config.url) throw new Error("TTS endpoint is not configured");
	const { bytes, contentType } = await loadReferenceAudio(config.referenceAudio);
	if (bytes.length > 10 * 1024 * 1024) throw new Error("reference audio exceeds the 10 MB voice upload limit");
	const name = voiceNameForReference(config.referenceAudio);
	const fileName = referenceFileName(config.referenceAudio) || "reference.wav";
	const form = new FormData();
	form.append("audio_sample", new Blob([new Uint8Array(bytes)], { type: contentType }), fileName);
	form.append("name", name);
	// The endpoint records a consent id per voice; the bridge attests for its own user.
	form.append("consent", "nife-webui");
	const refText = config.referenceText.trim();
	if (refText) form.append("ref_text", refText.slice(0, 4000));
	const headers: Record<string, string> = {};
	const key = secret(config.apiKey);
	if (key) headers.Authorization = `Bearer ${key}`;
	const endpoint = new URL("/v1/audio/voices", speechUrl(config.url)).toString();
	let response: Awaited<ReturnType<typeof fetch>>;
	try {
		response = await fetch(endpoint, {
			method: "POST",
			headers,
			body: form,
			signal: AbortSignal.timeout(120_000),
		});
	} catch (error) {
		const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
		const detail = cause?.code || cause?.message || (error instanceof Error ? error.message : "network error");
		throw new Error(`could not reach voice upload endpoint: ${detail}`);
	}
	const body = await response.text();
	if (!response.ok) {
		const snippet = body.trim().slice(0, 200);
		throw new Error(`voice upload failed (${response.status})${snippet ? `: ${snippet}` : ""}`);
	}
	let data: { id?: unknown };
	try {
		data = JSON.parse(body) as { id?: unknown };
	} catch {
		throw new Error("voice upload returned invalid JSON");
	}
	const id = typeof data?.id === "string" && data.id.trim() ? data.id.trim() : name;
	return { id: id.toLowerCase(), expiresAt: "", kind: "voice" };
}

/** Unsloth / Qwen3-TTS style: raw bytes to `/api/inference/audio/inputs`, id + expiry back. */
async function uploadInputIdReference(config: StoredTtsConfig): Promise<{ id: string; expiresAt: string; kind: "input-id" }> {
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
	return { id, expiresAt, kind: "input-id" };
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

/** A hung non-streaming reply must not hold the turn open forever; slow generations stream instead. */
const REQUEST_TIMEOUT_MS = 300_000;
/** Streaming: abort only when no delta arrives for this long — a live-but-slow generation is kept. */
const STREAM_INACTIVITY_TIMEOUT_MS = 90_000;

/** Wrap raw 16-bit little-endian PCM in a canonical WAV container (the streaming wire format). */
function pcmToWav(pcm: Buffer, sampleRate: number, channels: number): Buffer {
	const bitsPerSample = 16;
	const blockAlign = (channels * bitsPerSample) / 8;
	const byteRate = sampleRate * blockAlign;
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + pcm.length, 4);
	header.write("WAVE", 8);
	header.write("fmt ", 12);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20); // PCM
	header.writeUInt16LE(channels, 22);
	header.writeUInt32LE(sampleRate, 24);
	header.writeUInt32LE(byteRate, 28);
	header.writeUInt16LE(blockAlign, 32);
	header.writeUInt16LE(bitsPerSample, 34);
	header.write("data", 36);
	header.writeUInt32LE(pcm.length, 40);
	return Buffer.concat([header, pcm], 44 + pcm.length);
}

/**
 * Consume a `text/event-stream` speech reply and reassemble the clip. Drama-3 / vLLM-Omni send
 * `speech.audio.delta` events whose `audio` field is base64 16-bit PCM (carrying `sample_rate` and
 * `channels`), ending with `speech.audio.done`. Any `*audio.delta*` / `*done*` variant is accepted so
 * a provider that renames the events still streams; an `*error*` event surfaces as a failure.
 */
async function collectSpeechPcm(body: ReadableStream<Uint8Array>): Promise<{ pcm: Buffer; sampleRate: number; channels: number }> {
	const decoder = new TextDecoder();
	const chunks: Buffer[] = [];
	let sampleRate = 44_100;
	let channels = 1;
	let buffer = "";
	let finished = false;
	const consume = (rawEvent: string) => {
		let data = "";
		for (const line of rawEvent.split("\n")) {
			if (line.startsWith("data:")) data += (data ? "\n" : "") + line.slice(5).replace(/^ /, "");
		}
		if (!data.trim()) return;
		let parsed: { type?: string; audio?: string; sample_rate?: number; channels?: number; error?: { message?: string } | string; message?: string };
		try {
			parsed = JSON.parse(data);
		} catch {
			return; // not JSON (a comment or keep-alive): nothing to take
		}
		const type = typeof parsed.type === "string" ? parsed.type : "";
		if (type.includes("audio.delta")) {
			if (typeof parsed.audio === "string" && parsed.audio) chunks.push(Buffer.from(parsed.audio, "base64"));
			if (typeof parsed.sample_rate === "number" && parsed.sample_rate > 0) sampleRate = parsed.sample_rate;
			if (typeof parsed.channels === "number" && parsed.channels > 0) channels = parsed.channels;
		} else if (type.includes("done") || type.includes("completed")) {
			finished = true;
		} else if (type.includes("error")) {
			const nested = typeof parsed.error === "string" ? parsed.error : parsed.error?.message;
			throw new Error(`TTS server returned an error: ${nested || parsed.message || data.slice(0, 160)}`);
		}
	};
	const reader = body.getReader();
	while (!finished) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		let boundary: number;
		while ((boundary = buffer.indexOf("\n\n")) !== -1) {
			const rawEvent = buffer.slice(0, boundary);
			buffer = buffer.slice(boundary + 2);
			consume(rawEvent);
		}
	}
	buffer += decoder.decode();
	if (!finished && buffer.trim()) consume(buffer);
	return { pcm: Buffer.concat(chunks), sampleRate, channels };
}

/**
 * The streaming half of synthesis: POST with `stream: true` + `response_format: "pcm"`, read the SSE
 * deltas, and wrap the PCM as WAV. The abort is an inactivity clock reset on every chunk, so a
 * generation that is slow but alive is never cut while a genuinely stalled one is.
 */
async function synthesizeStreaming(endpoint: string, payload: Record<string, unknown>, headers: Record<string, string>): Promise<SynthesizedAudio> {
	const controller = new AbortController();
	let inactivity: ReturnType<typeof setTimeout> | undefined;
	const arm = () => {
		if (inactivity) clearTimeout(inactivity);
		inactivity = setTimeout(() => controller.abort(), STREAM_INACTIVITY_TIMEOUT_MS);
	};
	arm();
	let response: Response;
	try {
		response = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(payload), signal: controller.signal });
	} catch (error) {
		if (inactivity) clearTimeout(inactivity);
		const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
		const detail = cause?.code || cause?.message || (error instanceof Error ? error.message : "network error");
		throw new Error(`could not reach TTS server: ${detail}`);
	}
	try {
		if (!response.ok) {
			const snippet = (await response.text().catch(() => "")).trim().slice(0, 200);
			if (response.status === 400 && payload.max_new_tokens !== undefined) {
				const retry = { ...payload };
				delete retry.max_new_tokens;
				return await synthesizeStreaming(endpoint, retry, headers);
			}
			throw new Error(`TTS server answered ${response.status}${snippet ? `: ${snippet}` : ""}`);
		}
		const contentType = (response.headers.get("content-type") || "").split(";")[0].trim();
		if (/json/i.test(contentType)) {
			const textBody = (await response.text().catch(() => "")).trim();
			let message = textBody.slice(0, 160);
			try {
				const parsed = JSON.parse(textBody) as { error?: { message?: string } | string; message?: string };
				const nested = typeof parsed.error === "string" ? parsed.error : parsed.error?.message;
				message = nested || parsed.message || message;
			} catch { /* keep the raw snippet */ }
			throw new Error(`TTS server returned an error: ${message}`);
		}
		if (!response.body) throw new Error("TTS server returned no audio");
		let pcm: Buffer;
		let sampleRate: number;
		let channels: number;
		try {
			({ pcm, sampleRate, channels } = await collectSpeechPcm(response.body));
		} catch (error) {
			if (controller.signal.aborted) throw new Error(`TTS stream stalled: no audio for ${STREAM_INACTIVITY_TIMEOUT_MS / 1000}s`);
			throw error;
		}
		if (!pcm.length) throw new Error("TTS server returned no audio");
		return { audio: pcmToWav(pcm, sampleRate, channels), contentType: "audio/wav" };
	} finally {
		if (inactivity) clearTimeout(inactivity);
	}
}

/** Synthesize one utterance through the configured OpenAI-compatible speech endpoint. */
export async function synthesizeTts(config: StoredTtsConfig, text: string): Promise<SynthesizedAudio> {
	if (!config.url) throw new Error("TTS endpoint is not configured");
	const input = String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 2000);
	if (!input) throw new Error("text is empty");
	const endpoint = speechUrl(config.url);
	const format = normalizeFormat(config.format) || DEFAULT_CONFIG.format;
	// Streaming asks for raw PCM deltas and rewraps them as WAV; the streaming wire format is pcm.
	const streaming = config.stream === true;
	const payload: Record<string, unknown> = {
		input,
		response_format: streaming ? "pcm" : format,
	};
	if (streaming) payload.stream = true;
	const model = config.model.trim();
	if (model) payload.model = model;
	const voice = config.voice.trim();
	if (voice) payload.voice = voice;
	const speed = normalizeSpeed(config.speed);
	if (speed !== undefined && speed !== 1) payload.speed = speed;
	const maxNewTokens = normalizeMaxNewTokens(config.maxNewTokens);
	if (maxNewTokens !== undefined && maxNewTokens > 0) payload.max_new_tokens = maxNewTokens;
	// Voice cloning payload, per the resolved dialect (see effectiveCloneMode).
	const cloneMode = await effectiveCloneMode(config);
	const refText = config.referenceText.trim().slice(0, 4000);
	if (cloneMode === "voice") {
		if (!config.referenceInputId) throw new Error("reference voice is not uploaded yet");
		// The uploaded voice name replaces the plain speaker; the transcript rides along so a
		// voice stored without one still clones (Drama 3 requires ref_text next to a reference).
		payload.voice = config.referenceInputId;
		if (refText) payload.ref_text = refText;
	}
	else if (cloneMode === "url") {
		// The TTS server downloads the reference itself: hand it the locator unchanged.
		payload.ref_audio = config.referenceAudio;
		if (refText) payload.ref_text = refText;
	}
	else if (cloneMode === "inline") {
		const { bytes, contentType } = await loadReferenceAudio(config.referenceAudio);
		payload.ref_audio = `data:${contentType};base64,${bytes.toString("base64")}`;
		if (refText) payload.ref_text = refText;
	}
	else if (cloneMode === "input-id" && config.referenceInputId) {
		payload.reference = { input_id: config.referenceInputId };
		if (refText) payload.reference_text = refText;
		payload.audio_options = { x_vector_only_mode: config.xVectorOnlyMode !== false };
	}
	const headers: Record<string, string> = { "content-type": "application/json" };
	const key = secret(config.apiKey);
	if (key) headers.Authorization = `Bearer ${key}`;
	if (streaming) {
		headers.Accept = "text/event-stream";
		return synthesizeStreaming(endpoint, payload, headers);
	}
	const post = async (requestPayload: Record<string, unknown>) => {
		try {
			return await fetch(endpoint, {
				method: "POST",
				headers,
				body: JSON.stringify(requestPayload),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch (error) {
			const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
			const detail = cause?.code || cause?.message || (error instanceof Error ? error.message : "network error");
			throw new Error(`could not reach TTS server: ${detail}`);
		}
	};
	let response = await post(payload);
	let body = Buffer.from(await response.arrayBuffer());
	if (!response.ok && response.status === 400 && payload.max_new_tokens !== undefined) {
		const retryPayload = { ...payload };
		delete retryPayload.max_new_tokens;
		response = await post(retryPayload);
		body = Buffer.from(await response.arrayBuffer());
	}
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
