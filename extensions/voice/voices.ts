/**
 * The TTS voice library — the curated list of cloning voices the bridge offers.
 *
 * A voice is a named reference: an audio locator (`refAudio`, an http(s) URL or a local path the
 * bridge can read) plus the transcript (`refText`) the model needs alongside it. One voice is the
 * default; the user may also pick one explicitly (`active`), or choose `random` to omit `voice`
 * and every reference field so the TTS server picks a random speaker. Synthesis resolves the
 * reference in this order: an explicit `referenceAudio` in the tts config wins, then the active
 * voice, then the default voice, and only then does the request go out without a reference.
 *
 * The list lives in the `ttsVoices` section of models.json — a top-level section nife ignores as
 * unknown. Hub sync merges the hub's section into the local one (local-only voices survive,
 * matching voices take the hub metadata) instead of replacing it. Audio files themselves are
 * uploaded separately (to the S3 upstream when configured, else the local store); this module
 * only holds the metadata.
 */
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "nife-coding-agent";
import { updateConfig } from "../config/store.ts";

export interface TtsVoice {
	id: string;
	name: string;
	/** Reference locator: an http(s) URL or a local audio path the bridge can read. */
	refAudio: string;
	/** Transcript of the reference audio, required by cloning models such as Drama 3. */
	refText: string;
	/** Marks the fallback voice used when nothing is explicitly active. */
	isDefault?: boolean;
}

export interface TtsVoicesConfig {
	/** The explicitly chosen voice id; "" means "follow the default". */
	active: string;
	/** When true, synthesis sends no voice/reference and lets the server pick a random speaker. */
	random: boolean;
	voices: TtsVoice[];
}

export const DEFAULT_TTS_VOICES: TtsVoicesConfig = { active: "", random: false, voices: [] };

function modelsFile(): string {
	return join(getAgentDir(), "models.json");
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

function text(value: unknown, max: number): string {
	return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function newVoiceId(): string {
	return `voice-${randomBytes(4).toString("hex")}`;
}

/** Lenient parse of the persisted `ttsVoices` section; unusable entries are dropped. */
export function parseTtsVoices(value: unknown): TtsVoicesConfig {
	const record = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
	const voices: TtsVoice[] = [];
	const seen = new Set<string>();
	for (const entry of Array.isArray(record.voices) ? record.voices : []) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const raw = entry as Record<string, unknown>;
		const refAudio = text(raw.refAudio, 2000);
		if (!refAudio) continue;
		let id = text(raw.id, 64);
		if (!id || seen.has(id)) id = newVoiceId();
		seen.add(id);
		const voice: TtsVoice = { id, name: text(raw.name, 120) || "音色", refAudio, refText: text(raw.refText, 4000) };
		if (raw.isDefault === true) voice.isDefault = true;
		voices.push(voice);
	}
	// At most one default: keep the first mark, drop the rest.
	let markedDefault = false;
	for (const voice of voices) {
		if (!voice.isDefault) continue;
		if (markedDefault) delete voice.isDefault;
		else markedDefault = true;
	}
	const active = text(record.active, 64);
	const random = record.random === true;
	return { active: random ? "" : voices.some((voice) => voice.id === active) ? active : "", random, voices };
}

/**
 * Merge a hub-synced voice library into the local one. Local-only voices survive; a hub voice
 * that matches a local voice by id (or by name when the ids differ) replaces its metadata in
 * place while keeping the local id — an explicit local selection keeps pointing at the same
 * voice — and hub-only voices are appended. A default on the hub replaces the local default;
 * otherwise the local default is kept. The active/random selection is local state and stays as
 * is, unless the local library was empty and the hub supplies a selection.
 */
export function mergeTtsVoices(local: TtsVoicesConfig, remote: TtsVoicesConfig): TtsVoicesConfig {
	const hadLocalVoices = local.voices.length > 0;
	const merged: TtsVoice[] = local.voices.map((voice) => ({ ...voice }));
	const byId = new Map<string, number>();
	const byName = new Map<string, number>();
	const remember = (voice: TtsVoice, index: number): void => {
		byId.set(voice.id, index);
		const key = voice.name.trim();
		if (key && !byName.has(key)) byName.set(key, index);
	};
	merged.forEach(remember);
	let remoteDefault = -1;
	for (const incoming of remote.voices) {
		const key = incoming.name.trim();
		let index = byId.get(incoming.id);
		if (index === undefined) index = byName.get(key);
		if (index === undefined) {
			const added: TtsVoice = { id: incoming.id, name: incoming.name, refAudio: incoming.refAudio, refText: incoming.refText };
			merged.push(added);
			index = merged.length - 1;
			remember(added, index);
		} else {
			const existing = merged[index];
			// Hub metadata wins; the local id stays so the local active pick keeps matching.
			const updated: TtsVoice = {
				id: existing.id,
				name: incoming.name,
				refAudio: incoming.refAudio,
				refText: incoming.refText,
				...(existing.isDefault ? { isDefault: true } : {}),
			};
			merged[index] = updated;
			const updatedKey = updated.name.trim();
			if (updatedKey) byName.set(updatedKey, index);
		}
		if (incoming.isDefault && remoteDefault === -1) remoteDefault = index;
	}
	// A hub default wins over a local default; with no hub default the local one is preserved.
	if (remoteDefault !== -1) {
		for (const [index, voice] of merged.entries()) {
			if (index === remoteDefault) voice.isDefault = true;
			else delete voice.isDefault;
		}
	}
	return parseTtsVoices({
		active: hadLocalVoices ? local.active : remote.active,
		random: hadLocalVoices ? local.random : remote.random,
		voices: merged,
	});
}

export async function loadTtsVoices(): Promise<TtsVoicesConfig> {
	const root = await readModelsRoot();
	return parseTtsVoices(root.ttsVoices);
}

export async function saveTtsVoices(next: TtsVoicesConfig): Promise<TtsVoicesConfig> {
	const cleaned = parseTtsVoices({ active: next.active, random: next.random, voices: next.voices });
	const root = await updateConfig(modelsFile(), readModelsRoot, (current) => ({
		// nife requires a providers key in models.json; keep the file valid when it was absent.
		providers: {},
		...current,
		ttsVoices: { active: cleaned.active, random: cleaned.random, voices: cleaned.voices },
	}));
	return parseTtsVoices((root as Record<string, unknown>).ttsVoices);
}

/** Add or replace a voice by id; `isDefault` clears the flag on every other voice. */
export async function addTtsVoice(input: {
	id?: string;
	name?: string;
	refAudio: string;
	refText?: string;
	isDefault?: boolean;
}): Promise<TtsVoicesConfig> {
	const refAudio = text(input.refAudio, 2000);
	if (!refAudio) throw new Error("参考音频不能为空");
	const current = await loadTtsVoices();
	const id = text(input.id, 64) || newVoiceId();
	const voice: TtsVoice = {
		id,
		name: text(input.name, 120) || "音色",
		refAudio,
		refText: text(input.refText, 4000),
		...(input.isDefault ? { isDefault: true } : {}),
	};
	const voices = current.voices.filter((entry) => entry.id !== id).map((entry) => ({ ...entry }));
	voices.push(voice);
	if (voice.isDefault) for (const entry of voices) if (entry.id !== id) delete entry.isDefault;
	// A first voice, or one replacing the active/absent selection, becomes active so it is used
	// (unless the user explicitly chose random generation, which should stay selected).
	const active = current.random
		? ""
		: current.active === id || !current.active || !voices.some((v) => v.id === current.active)
			? id : current.active;
	return saveTtsVoices({ active, random: current.random, voices });
}

export async function removeTtsVoice(id: string): Promise<TtsVoicesConfig> {
	const current = await loadTtsVoices();
	const voices = current.voices.filter((voice) => voice.id !== id).map((voice) => ({ ...voice }));
	if (voices.length === current.voices.length) throw new Error(`unknown voice ${id}`);
	const active = current.active === id ? "" : current.active;
	// If the default was removed, promote the first remaining voice so a fallback still exists.
	if (!voices.some((voice) => voice.isDefault) && voices.length) voices[0].isDefault = true;
	return saveTtsVoices({ active, random: current.random, voices });
}

export async function setActiveVoice(id: string): Promise<TtsVoicesConfig> {
	const current = await loadTtsVoices();
	if (id !== "" && !current.voices.some((voice) => voice.id === id)) throw new Error(`unknown voice ${id}`);
	return saveTtsVoices({ ...current, active: id, random: false });
}

/** Toggle random speaker selection; turning it on clears the explicit active pick. */
export async function setRandomVoice(random: boolean): Promise<TtsVoicesConfig> {
	const current = await loadTtsVoices();
	return saveTtsVoices({ ...current, active: random ? "" : current.active, random: random === true });
}

export async function setDefaultVoice(id: string): Promise<TtsVoicesConfig> {
	const current = await loadTtsVoices();
	if (!current.voices.some((voice) => voice.id === id)) throw new Error(`unknown voice ${id}`);
	const voices = current.voices.map((voice) => ({ ...voice, ...(voice.id === id ? { isDefault: true } : {}) }));
	for (const voice of voices) if (voice.id !== id) delete voice.isDefault;
	return saveTtsVoices({ ...current, voices });
}

/** The voice synthesis should use: the active pick, else the default, else the first, else none. */
export function resolveActiveVoice(config: TtsVoicesConfig): TtsVoice | null {
	if (config.random) return null;
	const active = config.voices.find((voice) => voice.id === config.active);
	if (active) return active;
	return config.voices.find((voice) => voice.isDefault) ?? config.voices[0] ?? null;
}

/**
 * The reference a synthesis request should carry. An explicit `customRefAudio` (the tts config's
 * own referenceAudio) wins and returns null so the caller keeps its configured reference; otherwise
 * the active/default voice supplies one.
 */
export function resolveVoiceReference(
	config: TtsVoicesConfig,
	customRefAudio: string,
): { refAudio: string; refText: string } | null {
	if (config.random || customRefAudio) return null;
	const voice = resolveActiveVoice(config);
	if (!voice) return null;
	return { refAudio: voice.refAudio, refText: voice.refText };
}

/** What the settings page and API expose: the list plus which voice is active/default. */
export function publicTtsVoices(config: TtsVoicesConfig) {
	const active = resolveActiveVoice(config);
	return {
		active: config.active,
		random: config.random === true,
		defaultId: config.voices.find((voice) => voice.isDefault)?.id ?? "",
		resolvedId: active?.id ?? "",
		voices: config.voices.map((voice) => ({ ...voice })),
	};
}