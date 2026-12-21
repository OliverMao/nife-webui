/**
 * Remote models.json sync (nife-modelhub).
 *
 * The hub address, account and password live in `~/.nife/webui/modelhub.json`
 * on the bridge, exactly like the ASR/TTS endpoints: the page only edits them
 * through /api/modelhub and never sees the password back. The bridge fetches
 * the catalog server-side and writes it over the local models.json.
 *
 * Env vars override the saved file: NIFE_WEBUI_MODELHUB_URL,
 * NIFE_WEBUI_MODELHUB_USER, NIFE_WEBUI_MODELHUB_PASSWORD.
 */
import { readFile } from "node:fs/promises";
import { updateConfig } from "./store.ts";

export interface StoredModelhubConfig {
	url: string;
	username: string;
	password: string;
	/** Version of the catalog last pulled from the hub; null = never pulled. */
	lastVersion: number | null;
	lastPulledAt: string;
	lastSha256: string;
}

export const DEFAULT_MODELHUB_CONFIG: StoredModelhubConfig = {
	url: "",
	username: "",
	password: "",
	lastVersion: null,
	lastPulledAt: "",
	lastSha256: "",
};

function textValue(value: unknown, max = 2000): string {
	return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export async function loadModelhubConfig(file: string): Promise<StoredModelhubConfig> {
	try {
		const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
		return {
			url: textValue(raw.url, 2000),
			username: textValue(raw.username, 200),
			password: textValue(raw.password, 4000),
			lastVersion: typeof raw.lastVersion === "number" && Number.isInteger(raw.lastVersion) ? raw.lastVersion : null,
			lastPulledAt: textValue(raw.lastPulledAt, 64),
			lastSha256: textValue(raw.lastSha256, 128),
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
		lastVersion: config.lastVersion,
		lastPulledAt: config.lastPulledAt,
		lastSha256: config.lastSha256,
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
	return updateConfig(file, loadModelhubConfig, (current) => merge(current, input));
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

/** Record a successful pull so the settings panel can show "last synced vN". */
export function recordModelhubPull(
	file: string,
	info: { version: number | null; sha256: string },
): Promise<StoredModelhubConfig> {
	return updateConfig(file, loadModelhubConfig, (current) => ({
		...current,
		lastVersion: info.version,
		lastSha256: info.sha256,
		lastPulledAt: new Date().toISOString(),
	}));
}
