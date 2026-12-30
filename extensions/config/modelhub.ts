/**
 * Remote models.json sync (nife-modelhub).
 *
 * The hub address, account and password live in `~/.nife/webui/modelhub.json`
 * on the bridge, exactly like the voice-input/TTS settings: the page only edits them
 * through /api/modelhub and never sees the password back. The bridge fetches
 * the catalog server-side and writes it over the local models.json.
 *
 * Env vars override the saved file: NIFE_WEBUI_MODELHUB_URL,
 * NIFE_WEBUI_MODELHUB_USER, NIFE_WEBUI_MODELHUB_PASSWORD.
 */
import { readFile } from "node:fs/promises";
import { updateConfig } from "./store.ts";
import { writeWindowsPrivateFile } from "./windows-private-file.ts";

const privateWriter = process.platform === "win32" ? writeWindowsPrivateFile : undefined;

export interface SyncRecord {
	version: number | null;
	sha256: string;
	at: string;
}

export interface StoredModelhubConfig {
	url: string;
	username: string;
	password: string;
	/** Last successful sync per hub document: models, image-gen, voice-input, tts. */
	lastSync: Record<string, SyncRecord>;
}

export const DEFAULT_MODELHUB_CONFIG: StoredModelhubConfig = {
	url: "",
	username: "",
	password: "",
	lastSync: {},
};

function textValue(value: unknown, max = 2000): string {
	return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function readSyncRecord(value: unknown): SyncRecord | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	return {
		version: typeof record.version === "number" && Number.isInteger(record.version) ? record.version : null,
		sha256: textValue(record.sha256, 128),
		at: textValue(record.at, 64),
	};
}

export async function loadModelhubConfig(file: string): Promise<StoredModelhubConfig> {
	try {
		const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
		const lastSync: Record<string, SyncRecord> = {};
		if (raw.lastSync && typeof raw.lastSync === "object" && !Array.isArray(raw.lastSync)) {
			for (const [doc, value] of Object.entries(raw.lastSync as Record<string, unknown>)) {
				const record = readSyncRecord(value);
				if (record) lastSync[doc] = record;
			}
		}
		// Legacy single-document fields (models only).
		if (!lastSync.models && typeof raw.lastVersion === "number") {
			lastSync.models = { version: raw.lastVersion, sha256: textValue(raw.lastSha256, 128), at: textValue(raw.lastPulledAt, 64) };
		}
		return {
			url: textValue(raw.url, 2000),
			username: textValue(raw.username, 200),
			password: textValue(raw.password, 4000),
			lastSync,
		};
	} catch {
		return { ...DEFAULT_MODELHUB_CONFIG };
	}
}

/** What the page gets: no password, only whether one is stored. */
export function publicModelhubConfig(config: StoredModelhubConfig) {
	const effective = resolveModelhubConfig(config);
	return {
		url: config.url,
		username: config.username,
		hasPassword: effective.password.length > 0,
		lastSync: config.lastSync,
		effectiveUrl: effective.url,
		fromEnv: Boolean(process.env.NIFE_WEBUI_MODELHUB_URL),
	};
}

/** Env overrides win field by field, so a launch-time URL can keep a saved account. */
export function resolveModelhubConfig(config: StoredModelhubConfig): StoredModelhubConfig {
	return {
		...config,
		url: process.env.NIFE_WEBUI_MODELHUB_URL?.trim() || config.url,
		username: process.env.NIFE_WEBUI_MODELHUB_USER?.trim() || config.username,
		password: process.env.NIFE_WEBUI_MODELHUB_PASSWORD || config.password,
	};
}

export function saveModelhubConfig(file: string, input: Record<string, unknown>): Promise<StoredModelhubConfig> {
	return updateConfig(file, loadModelhubConfig, (current) => merge(current, input), privateWriter);
}

function merge(current: StoredModelhubConfig, input: Record<string, unknown>): StoredModelhubConfig {
	const next: StoredModelhubConfig = { ...current };
	if ("url" in input) {
		const url = textValue(input.url, 2000);
		if (url && !/^https?:\/\//i.test(url)) throw new Error("服务器地址必须以 http:// 或 https:// 开头");
		next.url = url.replace(/\/+$/, "");
	}
	if ("username" in input) next.username = textValue(input.username, 200);
	// An empty password field means "keep the stored one", exactly like the voice
	// forms; clearing is an explicit action.
	if (typeof input.password === "string" && input.password.trim()) {
		next.password = input.password.trim();
	}
	if (input.clearPassword === true) next.password = "";
	return next;
}

/** Record every document a sync applied, in one write. */
export function recordModelhubSync(
	file: string,
	applied: { doc: string; version: number | null; sha256: string }[],
): Promise<StoredModelhubConfig> {
	return updateConfig(file, loadModelhubConfig, (current) => {
		const lastSync = { ...current.lastSync };
		const at = new Date().toISOString();
		for (const entry of applied) lastSync[entry.doc] = { version: entry.version, sha256: entry.sha256, at };
		return { ...current, lastSync };
	}, privateWriter);
}
