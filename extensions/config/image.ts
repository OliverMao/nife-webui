/**
 * Image generation config.
 *
 * The config lives in the `imageGen` section of models.json (the same file nife reads
 * for its catalog; nife ignores unknown top-level sections), so the hub sync writes it
 * together with the providers and the image_gen tool reads it from one place. The old
 * standalone image-gen.json is migrated into models.json on first use and removed.
 */
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "nife-coding-agent";
import { updateConfig } from "./store.ts";

const modelsFile = join(getAgentDir(), "models.json");
const legacyFile = join(getAgentDir(), "image-gen.json");

export interface ImageGenModelEntry {
	id: string;
	name?: string;
}

export interface ImageGenConfig {
	endpoint?: string;
	apiKey?: string;
	model?: string;
	size?: string;
	/** Optional list the WebUI image page renders as a dropdown. */
	models?: ImageGenModelEntry[];
}

export class ImageConfigError extends Error {}

function field(value: unknown, limit: number): string {
	if (typeof value !== "string" || value.length > limit || /[\r\n\0]/.test(value)) {
		throw new ImageConfigError("请检查图像配置，字段过长或包含无效字符");
	}
	return value.trim();
}

function endpointOf(value: unknown): string {
	const input = field(value, 2048);
	if (!input) return "";
	const endpoint = input.replace(/\/+$/, "");
	let url: URL;
	try {
		url = new URL(endpoint);
	} catch {
		throw new ImageConfigError("请输入完整的 HTTP 或 HTTPS 接口地址");
	}
	if (!/^https?:\/\/[^/]/i.test(endpoint) || !url.hostname || url.username || url.password ||
		/[?#\s\\]/.test(endpoint)) {
		throw new ImageConfigError("接口地址仅支持 HTTP(S)，请移除登录信息、查询参数和片段");
	}
	return endpoint;
}

function sizeOf(value: unknown): string {
	const size = field(value, 64).toLowerCase().replace(/\s*[x×]\s*/g, "x");
	if (size && size !== "auto" && !/^[1-9]\d{0,5}x[1-9]\d{0,5}$/.test(size)) {
		throw new ImageConfigError("尺寸请填写宽×高（如 1024x1024）、auto 或留空");
	}
	return size;
}

function modelsOf(value: unknown): ImageGenModelEntry[] {
	if (!Array.isArray(value)) throw new ImageConfigError("imageGen.models 必须是数组");
	return value.map((entry, index) => {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new ImageConfigError(`imageGen.models[${index}] 必须是对象`);
		const { id, name } = entry as Record<string, unknown>;
		const cleanId = typeof id === "string" ? field(id, 256) : "";
		if (!cleanId) throw new ImageConfigError(`imageGen.models[${index}] 需要字符串 id`);
		if (name === undefined) return { id: cleanId };
		return { id: cleanId, name: field(name, 256) };
	});
}

async function readModelsRoot(): Promise<Record<string, unknown>> {
	let raw: string;
	try {
		raw = await readFile(modelsFile, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
		return parsed as Record<string, unknown>;
	} catch {
		throw new ImageConfigError("无法读取 models.json，请检查文件格式。原文件已保留。");
	}
}

/** Validate the stored imageGen section without dropping unknown keys (merge preserves them). */
function storedImageConfig(root: Record<string, unknown>): ImageGenConfig | null {
	const value = root.imageGen as Record<string, unknown> | undefined;
	if (value === undefined) return null;
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new ImageConfigError("models.json 的 imageGen 节必须是对象");
	for (const key of ["endpoint", "model", "size", "apiKey"]) {
		if (key in value && typeof value[key] !== "string") throw new ImageConfigError("models.json 的 imageGen 字段格式无效");
	}
	if (value.models !== undefined) modelsOf(value.models);
	return value as unknown as ImageGenConfig;
}

/** Normalize a whole config (hub sync payload / legacy file) from scratch. */
function normalizeImageConfig(input: Record<string, unknown>): ImageGenConfig {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new ImageConfigError("配置格式无效");
	const next: ImageGenConfig = {};
	if ("endpoint" in input) next.endpoint = endpointOf(input.endpoint);
	if ("model" in input) next.model = field(input.model, 256);
	if ("size" in input) next.size = sizeOf(input.size);
	if ("apiKey" in input) {
		const key = field(input.apiKey, 8192);
		if (key) next.apiKey = key;
	}
	if ("models" in input) next.models = modelsOf(input.models);
	if (next.apiKey && !next.endpoint) throw new ImageConfigError("请先填写图像接口地址");
	return next;
}

/**
 * One-time adoption of the old standalone image-gen.json: when models.json has no
 * imageGen section yet, its content moves in and the legacy file is removed.
 */
async function adoptLegacyConfig(root: Record<string, unknown>): Promise<ImageGenConfig | null> {
	if (root.imageGen !== undefined) return null;
	let raw: string;
	try {
		raw = await readFile(legacyFile, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new ImageConfigError("无法解析旧的 image-gen.json，未迁移。原文件已保留。");
	}
	const normalized = normalizeImageConfig((parsed ?? {}) as Record<string, unknown>);
	await updateConfig(modelsFile, readModelsRoot, (current) => {
		if (current.imageGen === undefined) current.imageGen = normalized;
		// nife requires a providers key in models.json; keep the file valid when it was absent.
		return { providers: {}, ...current, imageGen: current.imageGen };
	});
	await rm(legacyFile, { force: true });
	return normalized;
}

export async function loadImageConfig(): Promise<ImageGenConfig> {
	const root = await readModelsRoot();
	const migrated = await adoptLegacyConfig(root);
	if (migrated) return migrated;
	return storedImageConfig(root) ?? {};
}

// The browser never needs the stored secret, including after a save.
export function publicImageConfig(config: ImageGenConfig) {
	return {
		endpoint: endpointOf(config.endpoint ?? ""),
		model: config.model ?? "",
		size: config.size ?? "",
		hasKey: Boolean(config.apiKey?.trim()),
		models: Array.isArray(config.models) ? config.models : [],
	};
}

function merge(current: ImageGenConfig, patch: Record<string, unknown>): ImageGenConfig {
	if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new ImageConfigError("配置格式无效");
	const next = { ...current };
	const before = endpointOf(current.endpoint ?? "");
	if ("expectedEndpoint" in patch && patch.expectedEndpoint !== before) {
		throw new ImageConfigError("接口地址已在其他窗口更改，请重新载入后再保存");
	}
	if ("endpoint" in patch) next.endpoint = endpointOf(patch.endpoint);
	if ("model" in patch) next.model = field(patch.model, 256);
	if ("size" in patch) next.size = sizeOf(patch.size);
	if ("models" in patch) next.models = modelsOf(patch.models);
	const key = "apiKey" in patch ? field(patch.apiKey, 8192) : "";
	if (patch.clearKey === true) delete next.apiKey;
	else if (key) next.apiKey = key;
	else if (current.apiKey && before !== endpointOf(next.endpoint ?? "")) {
		throw new ImageConfigError("更换接口地址时请重新输入密钥，或先移除原密钥");
	}
	if (next.apiKey && !next.endpoint) throw new ImageConfigError("请先填写图像接口地址");
	return next;
}

export async function saveImageConfig(patch: Record<string, unknown>): Promise<ImageGenConfig> {
	const root = await updateConfig(modelsFile, readModelsRoot, (current) => {
		const next = merge(storedImageConfig(current) ?? {}, patch);
		// nife requires a providers key in models.json; keep the file valid when it was absent.
		return { providers: {}, ...current, imageGen: next };
	});
	return root.imageGen as ImageGenConfig;
}
