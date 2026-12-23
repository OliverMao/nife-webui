/**
 * Voice input through an Omni LLM instead of a dedicated ASR service.
 *
 * A selected model from models.json's provider catalog receives the recorded utterance as an
 * OpenAI-compatible chat-completions audio part (`input_audio`, falling back to `audio_url` when a
 * server rejects that shape) and answers with the transcript. The audio rides as inline base64 by
 * default; uploading it to an upstream S3 and sending its URL instead is opt-in via the `modelUrls`
 * switch, because many inference servers cannot fetch an external URL. The config lives in the `voiceInput`
 * section of models.json (`{ provider, model, language }`); the provider's baseUrl, key and headers
 * are reused, so there is no second endpoint to configure. When nothing is selected, a model whose
 * id/name contains "omni" or declares audio input is picked automatically.
 *
 * The browser-facing stream keeps the same shape as a streaming recognizer: `POST /api/voice/start`
 * opens a PCM16 session, `/api/voice/audio` feeds chunks, `/api/voice/events` streams `partial` /
 * `final` / `error` / `done`, and `/api/voice/stop` flushes the last transcript.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { getAgentDir } from "nife-coding-agent";
import { updateConfig } from "../config/store.ts";
import { putObjectToUpstream, putS3Bytes, resolveUpstream, UPLOADS_BUCKET, type S3Host } from "../files/s3.ts";

export interface VoiceInputConfig {
	/** Standalone OpenAI-compatible base URL (e.g. http://asr-host:8000/v1). When set, the model
	 * runs on this endpoint with its own key — no models.json provider catalog involved. Empty
	 * keeps the catalog behavior: provider/model below name a catalog entry. */
	url: string;
	/** API key for the standalone endpoint ($ENV_VAR supported); blank keeps the stored one. */
	apiKey: string;
	provider: string;
	model: string;
	language: string;
}

export interface ResolvedVoiceInputConfig {
	provider: string;
	model: string;
	language: string;
	endpoint: string;
	apiKey: string;
	headers: Record<string, string>;
	/** Whether the catalog entry declares audio input; false means the model may not listen at all. */
	declaresAudio: boolean;
}

export type VoiceInputEvent =
	| { type: "ready" }
	| { type: "partial"; text: string }
	| { type: "final"; text: string }
	| { type: "error"; message: string }
	| { type: "done" };

export const DEFAULT_VOICE_INPUT_CONFIG: VoiceInputConfig = { url: "", apiKey: "", provider: "", model: "", language: "auto" };

const SSE_HEADERS = {
	"content-type": "text/event-stream; charset=utf-8",
	"cache-control": "no-store, no-transform",
	connection: "keep-alive",
	"x-accel-buffering": "no",
};

function modelsFile(): string {
	return join(getAgentDir(), "models.json");
}

function text(value: unknown, max: number): string {
	return typeof value === "string" ? value.trim().slice(0, max) : "";
}

async function readModelsRoot(): Promise<Record<string, any>> {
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
		return parsed as Record<string, any>;
	} catch {
		throw new Error("无法读取 models.json，请检查文件格式。原文件已保留。");
	}
}

function storedConfig(root: Record<string, any>): VoiceInputConfig {
	const value = root.voiceInput as Record<string, unknown> | undefined;
	if (value === undefined) return { ...DEFAULT_VOICE_INPUT_CONFIG };
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("models.json 的 voiceInput 节必须是对象");
	return {
		url: text(value.url, 500),
		apiKey: text(value.apiKey, 500),
		provider: text(value.provider, 100),
		model: text(value.model, 200),
		language: text(value.language, 32) || "auto",
	};
}

export async function loadVoiceInputConfig(): Promise<VoiceInputConfig> {
	return storedConfig(await readModelsRoot());
}

function envValue(...names: string[]): string {
	for (const name of names) {
		const value = process.env[name];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return "";
}

function withEnv(config: VoiceInputConfig): VoiceInputConfig {
	return {
		url: envValue("NIFE_WEBUI_VOICE_URL") || config.url,
		apiKey: envValue("NIFE_WEBUI_VOICE_KEY", "NIFE_WEBUI_VOICE_API_KEY") || config.apiKey,
		provider: envValue("NIFE_WEBUI_VOICE_PROVIDER") || config.provider,
		model: envValue("NIFE_WEBUI_VOICE_MODEL") || config.model,
		language: envValue("NIFE_WEBUI_VOICE_LANGUAGE") || config.language || "auto",
	};
}

/** Merge a settings update over the current record; catalog mode keeps provider+model paired. */
function mergeConfig(current: VoiceInputConfig, input: Record<string, unknown>): VoiceInputConfig {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("voiceInput config must be an object");
	const next: VoiceInputConfig = { ...current };
	if ("url" in input) {
		if (typeof input.url !== "string") throw new Error("url must be a string");
		next.url = input.url.trim().slice(0, 500);
	}
	if ("apiKey" in input) {
		if (typeof input.apiKey !== "string") throw new Error("apiKey must be a string");
		// the page never echoes the key back: a blank field keeps the stored one
		const value = input.apiKey.trim().slice(0, 500);
		if (value) next.apiKey = value;
	}
	if ("provider" in input) {
		if (typeof input.provider !== "string") throw new Error("provider must be a string");
		next.provider = input.provider.trim().slice(0, 100);
	}
	if ("model" in input) {
		if (typeof input.model !== "string") throw new Error("model must be a string");
		next.model = input.model.trim().slice(0, 200);
	}
	// standalone mode carries a free-text model id with no provider; catalog mode needs the pair
	if (!next.url && ((next.provider && !next.model) || (!next.provider && next.model))) {
		throw new Error("provider and model must be chosen together");
	}
	if ("language" in input) {
		if (typeof input.language !== "string") throw new Error("language must be a string");
		next.language = input.language.trim().slice(0, 32) || "auto";
	}
	return next;
}

export async function saveVoiceInputConfig(input: Record<string, unknown>): Promise<VoiceInputConfig> {
	const root = await updateConfig(modelsFile(), readModelsRoot, (current) => ({
		providers: {},
		...current,
		voiceInput: mergeConfig(storedConfig(current), input),
	}));
	return storedConfig(root);
}

/** Validate a whole config (hub sync payload) from scratch. */
export function normalizeVoiceInputConfig(input: Record<string, unknown>): VoiceInputConfig {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("voiceInput config must be a JSON object");
	const url = text(input.url, 500);
	const provider = text(input.provider, 100);
	const model = text(input.model, 200);
	if (!url && ((provider && !model) || (!provider && model))) {
		throw new Error("voiceInput.provider and voiceInput.model must be set together");
	}
	return { url, apiKey: text(input.apiKey, 500), provider, model, language: text(input.language, 32) || "auto" };
}

/**
 * Auto-detect the voice input model. A model that declares audio input wins; otherwise the first
 * omni-named one is taken (a weaker signal — the name may match a model that never hears audio).
 */
function autoOmniModel(root: Record<string, any>): { provider: string; model: string } | null {
	const providers = root.providers;
	if (!providers || typeof providers !== "object") return null;
	const catalog: { provider: string; model: string; declared: boolean }[] = [];
	for (const [provider, entry] of Object.entries(providers)) {
		if (!entry || typeof entry !== "object") continue;
		const models = Array.isArray((entry as any).models) ? (entry as any).models : [];
		for (const model of models) {
			if (!model || typeof model !== "object" || typeof model.id !== "string" || !model.id) continue;
			const input = Array.isArray(model.input) ? model.input.map(String) : [];
			const haystack = `${provider} ${model.id} ${typeof model.name === "string" ? model.name : ""}`;
			const declared = input.includes("audio");
			if (declared || /omni/i.test(haystack)) catalog.push({ provider, model: model.id, declared });
		}
	}
	const pick = catalog.find((row) => row.declared) ?? catalog[0] ?? null;
	return pick ? { provider: pick.provider, model: pick.model } : null;
}

function chatCompletionsUrl(baseUrl: string): string {
	let url: URL;
	try {
		url = new URL(baseUrl);
	} catch {
		throw new Error("语音输入模型的 baseUrl 无效");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("语音输入模型必须使用 http:// 或 https://");
	const path = url.pathname.replace(/\/+$/, "");
	if (/\/chat\/completions$/i.test(path)) url.pathname = path;
	else if (/\/v\d+$/i.test(path)) url.pathname = `${path}/chat/completions`;
	else if (/\/v\d+\//i.test(path)) url.pathname = `${path}/chat/completions`;
	else url.pathname = `${path}/v1/chat/completions`;
	return url.toString();
}

function secret(value: string): string {
	const raw = (value ?? "").trim();
	if (!raw) return "";
	if (raw.startsWith("$") && raw.length > 1) return process.env[raw.slice(1)]?.trim() ?? "";
	return raw;
}

/** Resolve the configured model: the standalone endpoint when a url is set, else the catalog pick. */
export async function resolveVoiceInputConfig(stored: VoiceInputConfig): Promise<ResolvedVoiceInputConfig> {
	const config = withEnv(stored);
	if (config.url) {
		// standalone: the voiceInput record itself carries endpoint + key + model id
		const model = config.model.trim();
		if (!model) throw new Error("语音输入已配置独立接口地址，但缺少模型 id");
		const apiKey = secret(config.apiKey);
		const headers: Record<string, string> = {};
		if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
		return {
			provider: "",
			model,
			language: config.language || "auto",
			endpoint: chatCompletionsUrl(config.url),
			apiKey,
			headers,
			// a dedicated ASR endpoint is a deliberate choice; there is no catalog declaration to check
			declaresAudio: true,
		};
	}
	const root = await readModelsRoot();
	let provider = config.provider;
	let model = config.model;
	if (!provider || !model) {
		const auto = autoOmniModel(root);
		if (!auto) throw new Error("语音输入模型未配置：在设置 → 语音选择支持音频的 Omni 模型");
		provider = auto.provider;
		model = auto.model;
	}
	const providerEntry = root.providers?.[provider];
	if (!providerEntry || typeof providerEntry !== "object" || Array.isArray(providerEntry)) {
		throw new Error(`语音输入模型 ${provider}/${model} 未在 models.json 中配置`);
	}
	const models = Array.isArray(providerEntry.models) ? providerEntry.models : [];
	const modelEntry = models.find((entry: any) => entry && typeof entry === "object" && entry.id === model);
	if (!modelEntry) throw new Error(`语音输入模型 ${provider}/${model} 不在 models.json 的模型列表中`);
	const catalogInput = Array.isArray(modelEntry.input) ? modelEntry.input.map(String) : [];
	const baseUrl = (typeof modelEntry.baseUrl === "string" && modelEntry.baseUrl.trim()) ||
		(typeof providerEntry.baseUrl === "string" && providerEntry.baseUrl.trim()) || "";
	if (!baseUrl) throw new Error(`语音输入模型 ${provider}/${model} 没有配置 baseUrl`);
	const headers: Record<string, string> = {};
	for (const source of [providerEntry.headers, modelEntry.headers]) {
		if (!source || typeof source !== "object" || Array.isArray(source)) continue;
		for (const [name, value] of Object.entries(source)) if (typeof value === "string") headers[name] = value;
	}
	const apiKey = secret(typeof providerEntry.apiKey === "string" ? providerEntry.apiKey : typeof modelEntry.apiKey === "string" ? modelEntry.apiKey : "");
	if (apiKey && !Object.keys(headers).some((name) => name.toLowerCase() === "authorization")) {
		headers.Authorization = `Bearer ${apiKey}`;
	}
	return {
		provider,
		model,
		language: config.language || "auto",
		endpoint: chatCompletionsUrl(baseUrl),
		apiKey,
		headers,
		declaresAudio: catalogInput.includes("audio"),
	};
}

export async function publicVoiceInputConfig(stored: VoiceInputConfig) {
	const withUrl = withEnv(stored);
	let effective: ResolvedVoiceInputConfig | null = null;
	let error = "";
	try {
		effective = await resolveVoiceInputConfig(stored);
	} catch (caught) {
		error = caught instanceof Error ? caught.message : String(caught);
	}
	const configured = Boolean(effective);
	const standalone = Boolean(withUrl.url.trim());
	return {
		// the endpoint address is not a secret; the key never is
		url: withUrl.url,
		hasKey: Boolean(secret(withUrl.apiKey)),
		standalone,
		provider: effective?.provider ?? stored.provider,
		model: effective?.model ?? stored.model,
		language: stored.language || "auto",
		configured,
		auto: configured && !standalone && !stored.provider && !stored.model,
		effective: effective
			? { provider: effective.provider, model: effective.model, endpoint: effective.endpoint, declaresAudio: effective.declaresAudio }
			: null,
		...(error && !configured ? { error } : {}),
	};
}

/* ------------------------------------------------------------------ WAV + chat transcription */

function wavFromPcm16(pcm: Buffer, sampleRate: number): Buffer {
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + pcm.length, 4);
	header.write("WAVE", 8);
	header.write("fmt ", 12);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(sampleRate, 24);
	header.writeUInt32LE(sampleRate * 2, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(pcm.length, 40);
	return Buffer.concat([header, pcm]);
}

function audioPart(shape: "input_audio" | "audio_url", base64: string, audioUrl?: string): Record<string, unknown> {
	if (shape === "input_audio") {
		return { type: "input_audio", input_audio: { data: base64, format: "wav" } };
	}
	return { type: "audio_url", audio_url: { url: audioUrl ?? `data:audio/wav;base64,${base64}` } };
}

const stagedAudio = new Map<string, string>();
const STAGED_AUDIO_MAX = 64;

/**
 * Upload the WAV to the configured upstream S3 and return its public URL (null when unavailable).
 * Opt-in only: the `modelUrls` switch stays off by default because many inference servers cannot
 * fetch an external URL, so the WAV rides as inline base64 instead.
 */
async function stageAudioForModel(host: S3Host | null | undefined, wav: Buffer): Promise<string | null> {
	if (!host || !host.s3Config?.enabled || !host.s3Config.modelUrls) return null;
	const upstream = resolveUpstream(host.s3Config);
	if (!upstream) return null;
	const hash = createHash("sha256").update(wav).digest("hex");
	const cached = stagedAudio.get(hash);
	if (cached) return cached;
	try {
		const key = `voice-input/${hash}.wav`;
		await putS3Bytes(host, UPLOADS_BUCKET, key, wav, "audio/wav");
		const url = await putObjectToUpstream(upstream, key, wav);
		if (stagedAudio.size >= STAGED_AUDIO_MAX) {
			const oldest = stagedAudio.keys().next().value;
			if (oldest) stagedAudio.delete(oldest);
		}
		stagedAudio.set(hash, url);
		return url;
	} catch (error) {
		console.error(`webui: voice input S3 upload failed: ${error instanceof Error ? error.message : error}`);
		return null;
	}
}

function assistantText(data: any): string {
	const choice = data?.choices?.[0];
	const content = choice?.message?.content ?? choice?.text;
	if (typeof content === "string") return content.trim();
	if (Array.isArray(content)) {
		return content
			.map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
			.join("")
			.trim();
	}
	return "";
}

async function askOmni(
	config: ResolvedVoiceInputConfig,
	wav: Buffer,
	language: string,
	shape: "input_audio" | "audio_url",
	audioUrl?: string,
): Promise<{ ok: boolean; status: number; text: string; detail: string }> {
	const base64 = audioUrl ? "" : wav.toString("base64");
	const target = language && language !== "auto" ? language : "the spoken language";
	const prompt =
		`You are a speech recognition engine. Transcribe the speech in the audio verbatim into ${target}. ` +
		"Output only the transcript text. Do not add explanations, labels, quotes, or markdown.";
	const body = {
		model: config.model,
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: prompt }, audioPart(shape, base64, audioUrl)],
			},
		],
		stream: false,
		temperature: 0,
		max_tokens: 2048,
	};
	let response: Awaited<ReturnType<typeof fetch>>;
	try {
		response = await fetch(config.endpoint, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json", ...config.headers },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(120_000),
		});
	} catch (error) {
		const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
		const detail = cause?.code || cause?.message || (error instanceof Error ? error.message : "network error");
		throw new Error(`could not reach Omni voice model: ${detail}`);
	}
	const raw = await response.text();
	let detail = raw.trim().slice(0, 200);
	let text = "";
	try {
		const json = JSON.parse(raw);
		text = assistantText(json);
		const nested = json?.error?.message ?? json?.message;
		if (!response.ok && typeof nested === "string") detail = nested.slice(0, 200);
	} catch {
		// keep raw snippet
	}
	return { ok: response.ok, status: response.status, text, detail };
}

/** Transcribe one WAV clip through the resolved Omni model: inline base64 by default, staged through S3 only when the modelUrls switch is on. */
export async function transcribeWavWithOmni(
	config: ResolvedVoiceInputConfig,
	wav: Buffer,
	language = "",
	s3Host?: S3Host | null,
): Promise<string> {
	const audioUrl = await stageAudioForModel(s3Host, wav);
	let lastError = "voice model returned no transcript";
	let sawSuccess = false;
	const shapes = audioUrl ? (["audio_url"] as const) : (["input_audio", "audio_url"] as const);
	for (const shape of shapes) {
		const result = await askOmni(config, wav, language, shape, audioUrl ?? undefined);
		if (result.ok) {
			sawSuccess = true;
			if (result.text) return result.text.replace(/\s+/g, " ").trim();
			lastError = "voice model returned an empty transcript";
			continue;
		}
		lastError = `Omni voice model answered ${result.status}${result.detail ? `: ${result.detail}` : ""}`;
		// Only retry a different audio part shape when the server likely rejected the field itself.
		if (![400, 415, 422].includes(result.status)) break;
	}
	if (sawSuccess) return "";
	throw new Error(lastError);
}

/* ------------------------------------------------------------------ SSE session (browser) */

/** Same reconnectable SSE session shell the browser's VoiceClient expects. */
export abstract class VoiceSession {
	readonly id: string;
	readonly sampleRate: number;
	onDispose: (() => void) | undefined;
	private events: VoiceInputEvent[] = [];
	private sequence = 0;
	private stopPromise?: Promise<void>;
	private client: ServerResponse | null = null;
	private ping: ReturnType<typeof setInterval> | undefined;
	private detachTimer: ReturnType<typeof setTimeout> | undefined;
	private ended = false;

	constructor(sampleRate: number) {
		this.id = randomBytes(8).toString("hex");
		this.detachTimer = setTimeout(() => this.cancel(), 15_000);
		this.detachTimer.unref?.();
		this.sampleRate = sampleRate;
	}

	get closed(): boolean {
		return this.ended;
	}

	attach(res: ServerResponse, lastEventId = 0): void {
		clearInterval(this.ping);
		if (this.client && this.client !== res) {
			try {
				this.client.end();
			} catch {
				// already gone
			}
		}
		if (this.detachTimer) {
			clearTimeout(this.detachTimer);
			this.detachTimer = undefined;
		}
		res.writeHead(200, { ...SSE_HEADERS });
		res.flushHeaders?.();
		this.client = res;
		let id = this.sequence - this.events.length;
		for (const event of this.events) {
			id++;
			if (id > lastEventId) this.write(event, id);
		}
		if (this.ended) {
			try {
				res.end();
			} catch {
				// closed already
			}
			if (this.client === res) this.client = null;
			return;
		}
		this.ping = setInterval(() => {
			if (this.client && !this.client.writableEnded) this.client.write(": ping\n\n");
		}, 15_000);
		this.ping.unref?.();
		res.on("close", () => {
			if (this.client !== res) return;
			this.client = null;
			if (this.ping) {
				clearInterval(this.ping);
				this.ping = undefined;
			}
			if (this.ended) return;
			this.detachTimer = setTimeout(() => this.cancel(), 15_000);
			this.detachTimer.unref?.();
		});
	}

	feed(pcm: Buffer): void {
		if (this.ended || pcm.length === 0) return;
		try {
			this.onAudio(pcm);
		} catch (error) {
			this.fail(error instanceof Error ? error.message : "语音输入处理失败");
		}
	}

	stop(): Promise<void> {
		if (this.ended) return Promise.resolve();
		return this.stopPromise ??= this.onStop().catch((error: unknown) => {
			this.fail(error instanceof Error ? error.message : "语音输入结束失败");
		});
	}

	cancel(): void {
		this.finish();
	}

	protected abstract onAudio(pcm: Buffer): void;
	protected abstract onStop(): Promise<void>;
	protected abstract cleanup(): void;

	protected ready(): void {
		this.emit({ type: "ready" });
	}

	protected partial(text: string): void {
		const value = cleanText(text);
		if (value) this.emit({ type: "partial", text: value });
	}

	protected final(text: string): void {
		const value = cleanText(text);
		if (value) this.emit({ type: "final", text: value });
	}

	protected fail(message: string): void {
		this.emit({ type: "error", message: message || "voice input failed" });
		this.finish();
	}

	protected emit(event: VoiceInputEvent): void {
		if (this.ended) return;
		this.events.push(event);
		if (this.events.length > 500) this.events.splice(0, this.events.length - 500);
		this.write(event, ++this.sequence);
	}

	private write(event: VoiceInputEvent, id: number): void {
		const res = this.client;
		if (!res || res.writableEnded) return;
		try {
			res.write(`id: ${id}\ndata: ${JSON.stringify(event)}\n\n`);
		} catch {
			// client vanished
		}
	}

	protected finish(): void {
		if (this.ended) return;
		this.emit({ type: "done" });
		this.ended = true;
		if (this.ping) {
			clearInterval(this.ping);
			this.ping = undefined;
		}
		if (this.detachTimer) {
			clearTimeout(this.detachTimer);
			this.detachTimer = undefined;
		}
		const res = this.client;
		this.client = null;
		if (res && !res.writableEnded) {
			try {
				res.end();
			} catch {
				// closed already
			}
		}
		try {
			this.cleanup();
		} catch {
			// best effort
		}
		const dispose = this.onDispose;
		this.onDispose = undefined;
		dispose?.();
	}
}

function cleanText(value: unknown): string {
	return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

const SAMPLE_RATE = 16_000;
const FRAME_MS = 30;
const FRAME_BYTES = (SAMPLE_RATE * FRAME_MS / 1000) * 2;
const MIN_SPEECH_FRAMES = 7;
const FIRST_PARTIAL_BYTES = SAMPLE_RATE * 2 * 1.0;
const NEXT_PARTIAL_BYTES = SAMPLE_RATE * 2 * 1.8;

/** Accumulates PCM16, periodically asks the Omni model for an interim transcript, finalizes on stop. */
export class OmniVoiceSession extends VoiceSession {
	private readonly config: ResolvedVoiceInputConfig;
	private readonly language: string;
	private readonly s3Host: S3Host | null | undefined;
	private chunks: Buffer[] = [];
	private pcmBytes = 0;
	private leftover = Buffer.alloc(0);
	private speechFrames = 0;
	private noise = 0.005;
	private lastPartialBytes = 0;
	private partialEpoch = 0;
	private stopped = false;
	private chain: Promise<void> = Promise.resolve();
	private inFlight = 0;
	private cleaned = false;

	constructor(config: ResolvedVoiceInputConfig, language: string, s3Host?: S3Host | null) {
		super(SAMPLE_RATE);
		this.config = config;
		this.language = language;
		this.s3Host = s3Host;
		this.ready();
	}

	private static rms(frame: Buffer): number {
		let sum = 0;
		const samples = Math.floor(frame.length / 2);
		for (let i = 0; i < samples; i += 1) {
			const value = frame.readInt16LE(i * 2) / 32768;
			sum += value * value;
		}
		return samples ? Math.sqrt(sum / samples) : 0;
	}

	protected onAudio(pcm: Buffer): void {
		if (this.stopped || this.closed) return;
		const chunk = pcm.length % 2 ? pcm.subarray(0, pcm.length - 1) : pcm;
		if (!chunk.length) return;
		this.chunks.push(chunk);
		this.pcmBytes += chunk.length;
		const data = this.leftover.length ? Buffer.concat([this.leftover, chunk]) : chunk;
		let offset = 0;
		while (data.length - offset >= FRAME_BYTES) {
			const frame = data.subarray(offset, offset + FRAME_BYTES);
			offset += FRAME_BYTES;
			const rms = OmniVoiceSession.rms(frame);
			this.noise = this.noise * 0.96 + rms * 0.04;
			if (rms >= Math.max(0.008, this.noise * 3)) this.speechFrames += 1;
		}
		this.leftover = offset < data.length ? Buffer.from(data.subarray(offset)) : Buffer.alloc(0);
		const threshold = this.lastPartialBytes === 0 ? FIRST_PARTIAL_BYTES : NEXT_PARTIAL_BYTES;
		if (this.speechFrames >= MIN_SPEECH_FRAMES && this.inFlight === 0 && this.pcmBytes - this.lastPartialBytes >= threshold) {
			this.lastPartialBytes = this.pcmBytes;
			this.request("partial");
		}
	}

	private request(kind: "partial" | "final"): void {
		const pcm = Buffer.concat(this.chunks);
		if (!pcm.length) return;
		const wav = wavFromPcm16(pcm, SAMPLE_RATE);
		const epoch = this.partialEpoch;
		if (kind === "partial") this.inFlight += 1;
		this.chain = this.chain.then(async () => {
			try {
				const text = await transcribeWavWithOmni(this.config, wav, this.language, this.s3Host);
				if (kind === "partial") {
					if (epoch === this.partialEpoch && !this.stopped && !this.closed && text) this.partial(text);
				} else {
					this.final(text);
				}
			} catch (error) {
				if (kind === "partial" && epoch !== this.partialEpoch) return;
				this.fail(error instanceof Error ? error.message : "语音输入失败");
			} finally {
				if (kind === "partial") this.inFlight -= 1;
			}
		});
	}

	protected onStop(): Promise<void> {
		this.stopped = true;
		this.partialEpoch += 1;
		if (this.speechFrames >= MIN_SPEECH_FRAMES && this.pcmBytes > 0) this.request("final");
		this.leftover = Buffer.alloc(0);
		return this.chain.then(() => {
			this.finish();
		});
	}

	protected cleanup(): void {
		if (this.cleaned) return;
		this.cleaned = true;
		this.chunks = [];
		this.leftover = Buffer.alloc(0);
	}
}

export async function createVoiceInputSession(
	stored: VoiceInputConfig,
	language?: string,
	s3Host?: S3Host | null,
): Promise<OmniVoiceSession> {
	const config = await resolveVoiceInputConfig(stored);
	const chosen = (language || config.language || "auto").trim() || "auto";
	return new OmniVoiceSession(config, chosen, s3Host);
}

/** Test the selected model with one second of silence; resolves only when it answers. */
export async function testVoiceInputConfig(
	stored: VoiceInputConfig,
	s3Host?: S3Host | null,
): Promise<{ ok: boolean; message: string }> {
	try {
		const config = await resolveVoiceInputConfig(stored);
		const started = Date.now();
		const silence = Buffer.alloc(SAMPLE_RATE * 2);
		const text = await transcribeWavWithOmni(config, wavFromPcm16(silence, SAMPLE_RATE), config.language, s3Host);
		const elapsed = Date.now() - started;
		const label = config.provider ? `${config.provider}/${config.model}` : config.model;
		return { ok: true, message: `已连接 ${label}（${elapsed} ms）${text ? ` · ${text.slice(0, 80)}` : ""}` };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : "voice input model test failed" };
	}
}
