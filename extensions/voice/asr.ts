/**
 * Voice input (ASR) for the browser UI.
 *
 * The bridge owns the ASR endpoint configuration, so the API key never has to live in localStorage
 * or travel through a tunnel. The config lives in the `asr` section of models.json (the same file
 * nife reads for its catalog; nife ignores unknown top-level sections), so the hub sync writes it
 * together with the providers; the old standalone `~/.nife/webui/asr.json` is adopted into it on
 * first use and removed. Three streaming shapes are supported:
 *
 *  - `ws`       A simple, generic streaming WebSocket: binary PCM16 frames go up, JSON
 *               `{type:"partial"|"final", text}` messages come down. Easy to wrap around any model.
 *  - `realtime` OpenAI Realtime transcription schema, which llama.cpp's `llama-server /v1/realtime`
 *               speaks for GGUF models with a streaming audio encoder (Voxtral Realtime, LFM3-Audio
 *               live ASR) as well as OpenAI's own `gpt-4o-transcribe` family.
 *  - `whisper`  whisper.cpp `/inference` or an OpenAI-compatible `/v1/audio/transcriptions`
 *               endpoint (e.g. whisper-server with a GGUF/GGML model). Those are batch endpoints, so
 *               this session adds energy VAD, segments speech into utterances and asks for rolling
 *               partials while speaking - the browser still sees one continuous stream.
 *
 * Audio from the browser is always mono PCM16. The browser resamples to `session.sampleRate`
 * (16 kHz, 24 kHz when talking to OpenAI Realtime, or whatever `/v1/realtime` asked for).
 */
import { randomBytes } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir } from "nife-coding-agent";
import { updateConfig } from "../config/store.ts";
import type { ServerResponse } from "node:http";

export type AsrProtocol = "auto" | "ws" | "realtime" | "whisper";
export type ResolvedAsrProtocol = "ws" | "realtime" | "whisper";

export interface StoredAsrConfig {
	url: string;
	protocol: AsrProtocol;
	apiKey: string;
	model: string;
	language: string;
}

export interface EffectiveAsrConfig extends Omit<StoredAsrConfig, "protocol"> {
	protocol: ResolvedAsrProtocol;
}

export type AsrEvent =
	| { type: "ready" }
	| { type: "partial"; text: string }
	| { type: "final"; text: string }
	| { type: "error"; message: string }
	| { type: "done" };

export interface AsrSessionOptions {
	language?: string;
	/** Optional capture-rate hint; realtime sessions still follow the server when it dictates one. */
	sampleRate?: number;
}

const DEFAULT_CONFIG: StoredAsrConfig = {
	url: "",
	protocol: "auto",
	apiKey: "",
	model: "",
	language: "auto",
};

const SSE_HEADERS = {
	"content-type": "text/event-stream; charset=utf-8",
	"cache-control": "no-store, no-transform",
	connection: "keep-alive",
	"x-accel-buffering": "no",
};

function textValue(value: unknown, max = 2000): string {
	return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function parseProtocol(value: unknown): AsrProtocol | undefined {
	return value === "auto" || value === "ws" || value === "realtime" || value === "whisper" ? value : undefined;
}

export async function loadAsrConfig(): Promise<StoredAsrConfig> {
	const root = await readModelsRoot();
	const migrated = await adoptLegacyAsr(root);
	if (migrated) return migrated;
	return storedAsrConfig(root);
}

/** The config lives in models.json now; both paths resolve per call so tests can redirect them. */
function modelsFile(): string {
	return join(getAgentDir(), "models.json");
}

function legacyFile(): string {
	return join(dirname(getAgentDir()), "webui", "asr.json");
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

/** The stored asr section, normalized with the same lenient rules the old file load used. */
function storedAsrConfig(root: Record<string, unknown>): StoredAsrConfig {
	const value = root.asr as Record<string, unknown> | undefined;
	if (value === undefined) return { ...DEFAULT_CONFIG };
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("models.json 的 asr 节必须是对象");
	return {
		url: textValue(value.url),
		protocol: parseProtocol(value.protocol) ?? "auto",
		apiKey: textValue(value.apiKey, 4000),
		model: textValue(value.model, 200),
		language: textValue(value.language, 32),
	};
}

/** Put the asr section into models.json, keeping the file valid for nife when it was empty. */
async function writeAsrSection(value: StoredAsrConfig): Promise<void> {
	await updateConfig(modelsFile(), readModelsRoot, (current) => {
		if (current.asr !== undefined) return current;
		return { providers: {}, ...current, asr: value };
	});
}

/**
 * One-time adoption of the old standalone asr.json: when models.json has no asr section yet,
 * its content moves in and the legacy file is removed.
 */
async function adoptLegacyAsr(root: Record<string, unknown>): Promise<StoredAsrConfig | null> {
	if (root.asr !== undefined) return null;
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
		throw new Error("无法解析旧的 asr.json，未迁移。原文件已保留。");
	}
	const normalized = storedAsrConfig({ asr: (parsed ?? {}) as Record<string, unknown> });
	await writeAsrSection(normalized);
	await rm(legacy, { force: true });
	return normalized;
}

export async function saveAsrConfig(input: Record<string, unknown>): Promise<StoredAsrConfig> {
	const root = await updateConfig(modelsFile(), readModelsRoot, (current) => ({
		providers: {},
		...current,
		asr: mergeAsrConfig(storedAsrConfig(current), input),
	}));
	return root.asr as StoredAsrConfig;
}

/** Validate and normalize a whole config (hub sync payload) from scratch. */
export function normalizeAsrConfig(input: Record<string, unknown>): StoredAsrConfig {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("ASR config must be a JSON object");
	const url = textValue(input.url);
	if (url && !/^(?:wss?|https?):\/\//i.test(url)) {
		throw new Error("endpoint must start with ws://, wss://, http:// or https://");
	}
	const protocol = parseProtocol(input.protocol);
	if (input.protocol !== undefined && !protocol) throw new Error("unknown ASR protocol");
	return {
		url,
		protocol: protocol ?? "auto",
		apiKey: textValue(input.apiKey, 4000),
		model: textValue(input.model, 200),
		language: textValue(input.language, 32),
	};
}

function mergeAsrConfig(current: StoredAsrConfig, input: Record<string, unknown>): StoredAsrConfig {
	const next: StoredAsrConfig = { ...current };
	if ("url" in input) {
		const url = textValue(input.url);
		if (url && !/^(?:wss?|https?):\/\//i.test(url)) {
			throw new Error("endpoint must start with ws://, wss://, http:// or https://");
		}
		next.url = url;
	}
	if ("protocol" in input) {
		const protocol = parseProtocol(input.protocol);
		if (!protocol) throw new Error("unknown ASR protocol");
		next.protocol = protocol;
	}
	if ("apiKey" in input) next.apiKey = textValue(input.apiKey, 4000);
	if (input.clearKey === true) next.apiKey = "";
	if ("model" in input) next.model = textValue(input.model, 200);
	if ("language" in input) next.language = textValue(input.language, 32);
	return next;
}

function envValue(...names: string[]): string {
	for (const name of names) {
		const value = process.env[name];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return "";
}

export function resolveAsrProtocol(config: Pick<StoredAsrConfig, "protocol" | "url">): ResolvedAsrProtocol {
	if (config.protocol === "ws" || config.protocol === "realtime" || config.protocol === "whisper") return config.protocol;
	if (/^wss?:\/\//i.test(config.url)) return /\/realtime\b/i.test(config.url) ? "realtime" : "ws";
	if (/^https?:\/\//i.test(config.url)) return /\/realtime\b/i.test(config.url) ? "realtime" : "whisper";
	return "ws";
}

/** Env vars override the saved file without rewriting it (handy for a launcher script). */
export function resolveAsrConfig(stored: StoredAsrConfig): EffectiveAsrConfig {
	const url = envValue("NIFE_WEBUI_ASR_URL") || stored.url;
	const protocol = parseProtocol(envValue("NIFE_WEBUI_ASR_PROTOCOL")) ?? stored.protocol;
	const apiKey = envValue("NIFE_WEBUI_ASR_KEY", "NIFE_WEBUI_ASR_API_KEY") || stored.apiKey;
	const model = envValue("NIFE_WEBUI_ASR_MODEL") || stored.model;
	const language = envValue("NIFE_WEBUI_ASR_LANGUAGE") || stored.language;
	const base: StoredAsrConfig = { url, protocol, apiKey, model, language };
	return { ...base, protocol: resolveAsrProtocol(base) };
}

export function publicAsrConfig(stored: StoredAsrConfig) {
	const effective = resolveAsrConfig(stored);
	const savedUrl = stored.url.trim();
	return {
		url: savedUrl,
		protocol: stored.protocol,
		model: stored.model,
		language: stored.language || "auto",
		hasKey: Boolean(stored.apiKey.trim()),
		effective: {
			url: effective.url,
			protocol: effective.protocol,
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

function authHeaders(apiKey: string): Record<string, string> {
	const key = secret(apiKey);
	return key ? { Authorization: `Bearer ${key}` } : {};
}

function toWsUrl(raw: string): URL {
	const url = new URL(raw);
	if (url.protocol === "http:") url.protocol = "ws:";
	else if (url.protocol === "https:") url.protocol = "wss:";
	else if (url.protocol !== "ws:" && url.protocol !== "wss:") {
		throw new Error("WebSocket endpoint must use ws:// or wss://");
	}
	return url;
}

function isOpenAiUrl(url: URL): boolean {
	const host = url.hostname.toLowerCase();
	return host === "api.openai.com" || host.endsWith(".openai.com");
}

/**
 * Accepts whatever the user pasted: a base URL (`http://host:8081` or `https://api.openai.com/v1`)
 * or the full `/v1/realtime?intent=transcription` URL. `model` is only appended for non-OpenAI
 * hosts because llama.cpp's router expects it as a query parameter while OpenAI does not.
 */
function realtimeUrl(raw: string, model: string): string {
	const url = toWsUrl(raw);
	if (!/\/realtime\/?$/i.test(url.pathname)) {
		const base = url.pathname.replace(/\/+$/, "");
		url.pathname = /\/v1$/i.test(base) ? `${base}/realtime` : `${base}/v1/realtime`;
	}
	if (!url.searchParams.has("intent")) url.searchParams.set("intent", "transcription");
	const openai = isOpenAiUrl(url);
	if (!openai && model && !url.searchParams.has("model")) url.searchParams.set("model", model);
	return url.toString();
}

function cleanText(value: unknown): string {
	return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

/* ------------------------------------------------------------------ session base */

export abstract class AsrSession {
	readonly id: string;
	readonly sampleRate: number;
	/** Called once when the session ends, used by the bridge to drop it from its map. */
	onDispose: (() => void) | undefined;
	private events: AsrEvent[] = [];
	private sequence = 0;
	private stopPromise?: Promise<void>;
	private client: ServerResponse | null = null;
	private ping: ReturnType<typeof setInterval> | undefined;
	private detachTimer: ReturnType<typeof setTimeout> | undefined;
	private ended = false;

	constructor(sampleRate: number) {
		this.id = randomBytes(8).toString("hex");
		// A tab may disappear between POST /start and the first SSE connection.
		this.detachTimer = setTimeout(() => this.cancel(), 15_000);
		this.detachTimer.unref?.();
		this.sampleRate = sampleRate;
	}

	get closed(): boolean {
		return this.ended;
	}

	/** Attach the browser's EventSource to this session; buffered events replay first. */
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
			// A dropped EventSource reconnects on its own; keep the session alive for a short grace
			// period, then release the remote connection if nobody came back.
			this.detachTimer = setTimeout(() => this.cancel(), 15_000);
			this.detachTimer.unref?.();
		});
	}

	feed(pcm: Buffer): void {
		if (this.ended || pcm.length === 0) return;
		try {
			this.onAudio(pcm);
		} catch (error) {
			this.fail(error instanceof Error ? error.message : "ASR audio error");
		}
	}

	stop(): Promise<void> {
		if (this.ended) return Promise.resolve();
		return this.stopPromise ??= this.onStop().catch((error: unknown) => {
			this.fail(error instanceof Error ? error.message : "ASR stop failed");
		});
	}

	cancel(): void {
		this.finish();
	}

	protected abstract onAudio(pcm: Buffer): void;
	protected abstract onStop(): Promise<void>;
	/** Close sockets, timers and other remote resources. Must be idempotent. */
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
		this.emit({ type: "error", message: message || "ASR failed" });
		this.finish();
	}

	protected emit(event: AsrEvent): void {
		if (this.ended) return;
		this.events.push(event);
		if (this.events.length > 500) this.events.splice(0, this.events.length - 500);
		this.write(event, ++this.sequence);
	}

	private write(event: AsrEvent, id: number): void {
		const res = this.client;
		if (!res || res.writableEnded) return;
		try {
			res.write(`id: ${id}\ndata: ${JSON.stringify(event)}\n\n`);
		} catch {
			// client vanished; the close handler cleans up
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

/* ------------------------------------------------------------------ WebSocket helper */

interface SocketLike {
	readyState: number;
	send(data: string | Uint8Array): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: string, listener: (event: any) => void): void;
}

function socketErrorMessage(event: any): string {
	const message = event?.message || event?.error?.message || event?.error;
	return typeof message === "string" && message.trim() ? message.trim() : "connection failed";
}

function openSocket(url: string, headers: Record<string, string>): { ws: SocketLike; opened: Promise<void> } {
	const Ctor = (globalThis as unknown as { WebSocket?: new (url: string, options?: unknown) => SocketLike }).WebSocket;
	if (typeof Ctor !== "function") {
		throw new Error("WebSocket is unavailable in this Node runtime (Node 22 or newer is required)");
	}
	const ws = Object.keys(headers).length > 0 ? new Ctor(url, { headers }) : new Ctor(url);
	const opened = new Promise<void>((resolve, reject) => {
		let settled = false;
		const settle = (error?: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (error) reject(error);
			else resolve();
		};
		const timer = setTimeout(() => {
			try {
				ws.close();
			} catch {
				// ignore
			}
			settle(new Error(`timed out connecting to ${url}`));
		}, 10_000);
		timer.unref?.();
		ws.addEventListener("open", () => settle());
		ws.addEventListener("error", (event: any) => settle(new Error(`could not connect to ${url}: ${socketErrorMessage(event)}`)));
		ws.addEventListener("close", (event: any) => {
			const detail = event?.code ? ` (${event.code}${event?.reason ? ` ${event.reason}` : ""})` : "";
			settle(new Error(`connection to ${url} closed${detail}`));
		});
	});
	return { ws, opened };
}

/* ------------------------------------------------------------------ simple streaming WebSocket */

class WsSession extends AsrSession {
	private ws: SocketLike;
	private stopping = false;
	private stopTimer: ReturnType<typeof setTimeout> | undefined;
	private stopWaiters: Array<() => void> = [];
	private cleaned = false;

	constructor(ws: SocketLike, config: EffectiveAsrConfig, language: string) {
		super(16_000);
		this.ws = ws;
		ws.addEventListener("message", (event: any) => this.onMessage(event));
		ws.addEventListener("close", (event: any) => this.onClose(event));
		ws.addEventListener("error", (event: any) => {
			if (!this.closed) this.fail(socketErrorMessage(event));
		});
		this.sendJson({
			type: "start",
			format: "pcm16",
			sampleRate: this.sampleRate,
			channels: 1,
			...(language ? { language } : {}),
			...(config.model ? { model: config.model } : {}),
		});
		this.ready();
	}

	protected onAudio(pcm: Buffer): void {
		if (this.stopping || this.closed) return;
		this.ws.send(new Uint8Array(pcm));
	}

	private sendJson(value: unknown): void {
		try {
			this.ws.send(JSON.stringify(value));
		} catch {
			// the close handler reports a dead socket
		}
	}

	private onMessage(event: any): void {
		const raw = event?.data;
		if (typeof raw !== "string") return;
		let message: any;
		try {
			message = JSON.parse(raw);
		} catch {
			return;
		}
		if (!message || typeof message !== "object") return;
		const type = typeof message.type === "string" ? message.type : "";
		const value =
			typeof message.text === "string"
				? message.text
				: typeof message.transcript === "string"
					? message.transcript
					: "";
		if (type === "partial" || (message.final === false && value)) {
			this.partial(value);
			return;
		}
		if (type === "final" || message.is_final === true || message.final === true) {
			this.final(value);
			return;
		}
		if (type === "done" || message.is_end === true) {
			if (this.stopping) this.finish();
			return;
		}
		if (type === "error" || message.error) {
			this.fail(String(message.message || message.error?.message || message.error || "ASR error"));
			return;
		}
		// Bare `{text}` without a type is treated as an interim update for simple servers.
		if (!type && value) this.partial(value);
	}

	private onClose(event: any): void {
		if (this.closed) return;
		if (this.stopping) {
			this.finish();
			return;
		}
		const detail = event?.code ? ` (${event.code}${event?.reason ? ` ${event.reason}` : ""})` : "";
		this.fail(`ASR connection closed${detail}`);
	}

	protected onStop(): Promise<void> {
		if (this.closed) return Promise.resolve();
		if (!this.stopping) {
			this.stopping = true;
			this.sendJson({ type: "stop" });
		}
		return new Promise<void>((resolve) => {
			this.stopWaiters.push(resolve);
			if (this.stopWaiters.length === 1) {
				this.stopTimer = setTimeout(() => this.finish(), 3000);
				this.stopTimer.unref?.();
			}
		});
	}

	protected cleanup(): void {
		if (this.cleaned) return;
		this.cleaned = true;
		if (this.stopTimer) clearTimeout(this.stopTimer);
		this.stopTimer = undefined;
		try {
			this.ws.close(1000);
		} catch {
			// already closed
		}
		for (const resolve of this.stopWaiters.splice(0)) resolve();
	}
}

/* ------------------------------------------------------------------ OpenAI / llama.cpp realtime */

class RealtimeSession extends AsrSession {
	private ws: SocketLike;
	private openai: boolean;
	private stopping = false;
	private stopTimer: ReturnType<typeof setTimeout> | undefined;
	private stopWaiters: Array<() => void> = [];
	private cleaned = false;
	private items = new Map<string, string>();
	private flushed = new Set<string>();
	private active = "";
	/** OpenAI VAD can finish an utterance before the user stops; remember whether new audio followed. */
	private appendedSinceCompleted = false;

	constructor(ws: SocketLike, config: EffectiveAsrConfig, url: URL, sampleRate: number, language: string) {
		super(sampleRate);
		this.ws = ws;
		this.openai = isOpenAiUrl(url);
		ws.addEventListener("message", (event: any) => this.onMessage(event));
		ws.addEventListener("close", (event: any) => this.onClose(event));
		ws.addEventListener("error", (event: any) => {
			if (!this.closed) this.fail(socketErrorMessage(event));
		});
		this.configure(config, language);
		this.ready();
	}

	private sendJson(value: unknown): void {
		try {
			this.ws.send(JSON.stringify(value));
		} catch {
			// close handler reports the failure
		}
	}

	private configure(config: EffectiveAsrConfig, language: string): void {
		const lang = language && language !== "auto" ? language : "";
		if (this.openai) {
			const transcription: Record<string, unknown> = {
				model: config.model || "gpt-4o-transcribe",
			};
			if (lang) transcription.language = lang;
			const session: Record<string, unknown> = {
				type: "transcription",
				audio: {
					input: {
						format: { type: "audio/pcm", rate: this.sampleRate },
						transcription,
						turn_detection: { type: "server_vad", threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 500 },
					},
				},
			};
			this.sendJson({ type: "session.update", session });
			return;
		}
		// llama.cpp's /v1/realtime only reads audio.input.format.rate from session.update, but the
		// transcription block is included so the same code works with servers that read language/model.
		const input: Record<string, unknown> = {
			format: { type: "audio/pcm", rate: this.sampleRate },
		};
		if (lang || config.model) {
			const transcription: Record<string, unknown> = {};
			if (config.model) transcription.model = config.model;
			if (lang) transcription.language = lang;
			input.transcription = transcription;
		}
		this.sendJson({ type: "session.update", session: { type: "transcription", audio: { input } } });
	}

	protected onAudio(pcm: Buffer): void {
		if (this.stopping || this.closed) return;
		this.appendedSinceCompleted = true;
		this.sendJson({ type: "input_audio_buffer.append", audio: pcm.toString("base64") });
	}

	private flushActive(): void {
		if (!this.active) return;
		const value = this.items.get(this.active) ?? "";
		this.items.delete(this.active);
		this.flushed.add(this.active);
		this.active = "";
		if (value) this.final(value);
	}

	private onMessage(event: any): void {
		const raw = event?.data;
		if (typeof raw !== "string") return;
		let message: any;
		try {
			message = JSON.parse(raw);
		} catch {
			return;
		}
		if (!message || typeof message !== "object") return;
		const type = typeof message.type === "string" ? message.type : "";
		if (type === "conversation.item.input_audio_transcription.delta") {
			const id = String(message.item_id ?? "");
			const delta = typeof message.delta === "string" ? message.delta : "";
			if (!delta) return;
			if (this.active && this.active !== id) this.flushActive();
			this.active = id;
			const next = `${this.items.get(id) ?? ""}${delta}`;
			this.items.set(id, next);
			this.partial(next);
			return;
		}
		if (type === "conversation.item.input_audio_transcription.completed") {
			const id = String(message.item_id ?? "");
			const transcript =
				typeof message.transcript === "string" ? message.transcript : (this.items.get(id) ?? "");
			this.items.delete(id);
			if (this.active === id) this.active = "";
			if (this.flushed.delete(id)) {
				// already emitted when the item changed without a completed event
			} else if (transcript) {
				this.final(transcript);
			}
			this.appendedSinceCompleted = false;
			if (this.stopping) this.finish();
			return;
		}
		if (type === "conversation.item.input_audio_transcription.failed") {
			this.fail(String(message.error?.message || message.error || "transcription failed"));
			return;
		}
		if (type === "error") {
			const description = String(message.error?.message || message.message || "ASR error");
			if (this.stopping) {
				// A manual commit for an empty OpenAI VAD buffer can fail after everything was already
				// transcribed; that is not an error the user needs to hear.
				this.flushActive();
				this.finish();
				return;
			}
			this.fail(description);
		}
	}

	private onClose(event: any): void {
		if (this.closed) return;
		if (this.stopping) {
			this.flushActive();
			this.finish();
			return;
		}
		const detail = event?.code ? ` (${event.code}${event?.reason ? ` ${event.reason}` : ""})` : "";
		this.fail(`ASR connection closed${detail}`);
	}

	protected onStop(): Promise<void> {
		if (this.closed) return Promise.resolve();
		if (!this.stopping) {
			this.stopping = true;
			// OpenAI's server VAD may have committed and completed the last item already and no new
			// audio arrived since: there is nothing left to commit, so finish immediately.
			if (this.openai && !this.active && !this.appendedSinceCompleted) {
				this.finish();
				return Promise.resolve();
			}
			// llama.cpp understands `final:true` to drain its encoder; OpenAI's commit takes no flag.
			this.sendJson(this.openai ? { type: "input_audio_buffer.commit" } : { type: "input_audio_buffer.commit", final: true });
		}
		return new Promise<void>((resolve) => {
			this.stopWaiters.push(resolve);
			if (this.stopWaiters.length === 1) {
				this.stopTimer = setTimeout(() => {
					this.flushActive();
					this.finish();
				}, 3500);
				this.stopTimer.unref?.();
			}
		});
	}

	protected cleanup(): void {
		if (this.cleaned) return;
		this.cleaned = true;
		if (this.stopTimer) clearTimeout(this.stopTimer);
		this.stopTimer = undefined;
		try {
			this.ws.close(1000);
		} catch {
			// already closed
		}
		for (const resolve of this.stopWaiters.splice(0)) resolve();
	}
}

/* ------------------------------------------------------------------ whisper.cpp / OpenAI HTTP */

function wavFromPcm16(pcm: Buffer, sampleRate: number): Buffer {
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + pcm.length, 4);
	header.write("WAVE", 8);
	header.write("fmt ", 12);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20); // PCM
	header.writeUInt16LE(1, 22); // mono
	header.writeUInt32LE(sampleRate, 24);
	header.writeUInt32LE(sampleRate * 2, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(pcm.length, 40);
	return Buffer.concat([header, pcm]);
}

function isWhisperCppEndpoint(url: string): boolean {
	try {
		return /\/inference\/?$/i.test(new URL(url).pathname);
	} catch {
		return false;
	}
}

async function transcribeWav(config: EffectiveAsrConfig, wav: Buffer, language: string): Promise<string> {
	if (!/^https?:\/\//i.test(config.url)) throw new Error("Whisper endpoint must start with http:// or https://");
	const whisperCpp = isWhisperCppEndpoint(config.url);
	const form = new FormData();
	form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "audio.wav");
	form.append("response_format", "json");
	if (whisperCpp) {
		// whisper-server accepts temperature/language form fields; OpenAI-compatible servers differ.
		form.append("temperature", "0.0");
		if (language) form.append("language", language);
	} else {
		if (language && language !== "auto") form.append("language", language);
		form.append("model", config.model || "whisper-1");
	}
	const headers = authHeaders(config.apiKey);
	let response: Awaited<ReturnType<typeof fetch>>;
	try {
		response = await fetch(config.url, {
			method: "POST",
			headers,
			body: form,
			signal: AbortSignal.timeout(45_000),
		});
	} catch (error) {
		const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
		const detail = cause?.code || cause?.message || (error instanceof Error ? error.message : "network error");
		throw new Error(`could not reach ASR server: ${detail}`);
	}
	const body = await response.text();
	if (!response.ok) {
		throw new Error(`ASR server answered ${response.status}: ${body.trim().slice(0, 160)}`);
	}
	try {
		const data = JSON.parse(body) as { text?: unknown; transcript?: unknown };
		if (typeof data?.text === "string") return data.text;
		if (typeof data?.transcript === "string") return data.transcript;
		return "";
	} catch {
		return body.trim();
	}
}

const FRAME_MS = 30;
const FRAME_SAMPLES = (16_000 * FRAME_MS) / 1000; // 480 samples = 960 bytes per frame
const FRAME_BYTES = FRAME_SAMPLES * 2;
const PRE_ROLL_FRAMES = 10; // 300 ms
const SILENCE_FRAMES = 22; // 660 ms
const MIN_SPEECH_FRAMES = 7; // 210 ms
const MAX_SEGMENT_FRAMES = 500; // 15 s
const PARTIAL_FRAMES = 40; // first partial after 1.2 s of speech

class WhisperSession extends AsrSession {
	private config: EffectiveAsrConfig;
	private language: string;
	private leftover: Buffer = Buffer.alloc(0);
	private preRoll: Buffer[] = [];
	private segment: Buffer[] = [];
	private speaking = false;
	private speechFrames = 0;
	private silenceFrames = 0;
	private hits = 0;
	private epoch = 0;
	private nextPartialFrame = 0;
	private noise = 0.005;
	private chain: Promise<void> = Promise.resolve();
	private inFlight = 0;
	private stopping = false;
	private cleaned = false;

	constructor(config: EffectiveAsrConfig, language: string) {
		super(16_000);
		this.config = config;
		this.language = language;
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
		if (this.stopping || this.closed) return;
		const data = this.leftover.length ? Buffer.concat([this.leftover, pcm]) : pcm;
		let offset = 0;
		while (data.length - offset >= FRAME_BYTES) {
			const frame = data.subarray(offset, offset + FRAME_BYTES);
			offset += FRAME_BYTES;
			this.processFrame(frame);
		}
		this.leftover = offset < data.length ? Buffer.from(data.subarray(offset)) : Buffer.alloc(0);
	}

	private processFrame(frame: Buffer): void {
		const rms = WhisperSession.rms(frame);
		if (!this.speaking) {
			this.noise = this.noise * 0.96 + rms * 0.04;
			const threshold = Math.max(0.008, this.noise * 3);
			this.preRoll.push(frame);
			if (this.preRoll.length > PRE_ROLL_FRAMES) this.preRoll.shift();
			if (rms >= threshold) this.hits += 1;
			else this.hits = 0;
			if (this.hits >= 2) {
				this.speaking = true;
				this.segment = [...this.preRoll];
				this.speechFrames = this.hits;
				this.silenceFrames = 0;
				this.epoch += 1;
				this.nextPartialFrame = PARTIAL_FRAMES;
			}
			return;
		}
		this.segment.push(frame);
		const threshold = Math.max(0.008, this.noise * 3);
		if (rms >= threshold) {
			this.speechFrames += 1;
			this.silenceFrames = 0;
		} else {
			this.silenceFrames += 1;
		}
		const frames = this.segment.length;
		if (
			frames >= this.nextPartialFrame &&
			this.silenceFrames < SILENCE_FRAMES &&
			this.speechFrames >= MIN_SPEECH_FRAMES &&
			!this.stopping
		) {
			this.nextPartialFrame = frames + Math.round(PARTIAL_FRAMES * 0.8);
			this.request("partial", this.epoch);
		}
		if (this.silenceFrames >= SILENCE_FRAMES || frames >= MAX_SEGMENT_FRAMES) {
			this.finalizeSegment();
		}
	}

	private finalizeSegment(): void {
		const frames = this.segment;
		const speech = this.speechFrames;
		const pcm = Buffer.concat(frames);
		this.speaking = false;
		this.segment = [];
		this.speechFrames = 0;
		this.silenceFrames = 0;
		this.hits = 0;
		this.preRoll = frames.slice(-PRE_ROLL_FRAMES);
		const epoch = this.epoch;
		this.epoch += 1;
		if (speech < MIN_SPEECH_FRAMES || pcm.length === 0) return;
		this.request("final", epoch, pcm);
	}

	private request(kind: "partial" | "final", epoch: number, pcmOverride?: Buffer): void {
		if (kind === "partial" && this.inFlight > 0) return;
		const pcm = pcmOverride ?? Buffer.concat(this.segment);
		if (!pcm.length) return;
		const wav = wavFromPcm16(pcm, this.sampleRate);
		this.inFlight += 1;
		this.chain = this.chain.then(async () => {
			try {
				const text = await transcribeWav(this.config, wav, this.language);
				if (kind === "partial") {
					if (epoch === this.epoch && this.speaking && text) this.partial(text);
				} else {
					this.final(text);
				}
			} catch (error) {
				this.fail(error instanceof Error ? error.message : "ASR request failed");
			} finally {
				this.inFlight -= 1;
			}
		});
	}

	protected onStop(): Promise<void> {
		this.stopping = true;
		if (this.speaking && this.segment.length > 0) {
			const tail = this.leftover.length >= 2 ? this.leftover.subarray(0, this.leftover.length - (this.leftover.length % 2)) : null;
			if (tail && tail.length) this.segment.push(tail);
			this.finalizeSegment();
		}
		this.leftover = Buffer.alloc(0);
		return this.chain.then(() => {
			this.finish();
		});
	}

	protected cleanup(): void {
		if (this.cleaned) return;
		this.cleaned = true;
		this.speaking = false;
		this.segment = [];
		this.preRoll = [];
		this.leftover = Buffer.alloc(0);
	}
}

/* ------------------------------------------------------------------ factory + test */

export async function createAsrSession(
	stored: EffectiveAsrConfig,
	options: AsrSessionOptions = {},
): Promise<AsrSession> {
	if (!stored.url) throw new Error("ASR endpoint is not configured");
	const language = (options.language ?? stored.language ?? "").trim();
	const config: EffectiveAsrConfig = { ...stored, language };

	if (config.protocol === "whisper") {
		if (!/^https?:\/\//i.test(config.url)) throw new Error("Whisper endpoint must start with http:// or https://");
		return new WhisperSession(config, language);
	}

	if (config.protocol === "ws") {
		const url = toWsUrl(config.url).toString();
		const { ws, opened } = openSocket(url, authHeaders(config.apiKey));
		try {
			await opened;
		} catch (error) {
			try {
				ws.close();
			} catch {
				// ignore
			}
			throw error;
		}
		return new WsSession(ws, config, language);
	}

	const url = realtimeUrl(config.url, config.model);
	const parsed = new URL(url);
	const { ws, opened } = openSocket(url, authHeaders(config.apiKey));
	try {
		await opened;
	} catch (error) {
		try {
			ws.close();
		} catch {
			// ignore
		}
		throw error;
	}
	const sampleRate = isOpenAiUrl(parsed)
		? 24_000
		: options.sampleRate && options.sampleRate >= 8000 && options.sampleRate <= 48000
			? options.sampleRate
			: 16_000;
	return new RealtimeSession(ws, config, parsed, sampleRate, language);
}

export async function testAsrConfig(stored: EffectiveAsrConfig): Promise<{ ok: boolean; message: string }> {
	try {
		if (!stored.url) return { ok: false, message: "Endpoint URL is empty" };
		if (stored.protocol === "whisper") {
			if (!/^https?:\/\//i.test(stored.url)) return { ok: false, message: "Whisper endpoint must start with http:// or https://" };
			const started = Date.now();
			const silence = Buffer.alloc(16_000 * 2);
			const text = await transcribeWav(stored, wavFromPcm16(silence, 16_000), stored.language || "");
			const elapsed = Date.now() - started;
			return { ok: true, message: `Connected in ${elapsed} ms${text ? ` · ${text.slice(0, 80)}` : ""}` };
		}
		const url = stored.protocol === "realtime" ? realtimeUrl(stored.url, stored.model) : toWsUrl(stored.url).toString();
		const started = Date.now();
		const { ws, opened } = openSocket(url, authHeaders(stored.apiKey));
		await opened;
		try {
			ws.close(1000);
		} catch {
			// already closed
		}
		return { ok: true, message: `Connected in ${Date.now() - started} ms` };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : "connection failed" };
	}
}
