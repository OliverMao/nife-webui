import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "nife-coding-agent";
import { updateConfig } from "./store.ts";

const file = join(getAgentDir(), "image-gen.json");
export interface ImageGenConfig {
	endpoint?: string;
	apiKey?: string;
	model?: string;
	size?: string;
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

export async function loadImageConfig(path = file): Promise<ImageGenConfig> {
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	try {
		const config = JSON.parse(raw);
		if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error();
		for (const key of ["endpoint", "model", "size", "apiKey"]) {
			if (key in config && typeof config[key] !== "string") throw new Error();
		}
		return config;
	} catch {
		throw new ImageConfigError("无法读取 image-gen.json，请检查文件格式。原文件已保留。");
	}
}

// The browser never needs the stored secret, including after a save.
export function publicImageConfig(config: ImageGenConfig) {
	return {
		endpoint: endpointOf(config.endpoint ?? ""),
		model: config.model ?? "",
		size: config.size ?? "",
		hasKey: Boolean(config.apiKey?.trim()),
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
	if ("size" in patch) {
		const size = field(patch.size, 64).toLowerCase().replace(/\s*[x×]\s*/g, "x");
		if (size && size !== "auto" && !/^[1-9]\d{0,5}x[1-9]\d{0,5}$/.test(size)) {
			throw new ImageConfigError("尺寸请填写宽×高（如 1024x1024）、auto 或留空");
		}
		next.size = size;
	}
	const key = "apiKey" in patch ? field(patch.apiKey, 8192) : "";
	if (patch.clearKey === true) delete next.apiKey;
	else if (key) next.apiKey = key;
	else if (current.apiKey && before !== endpointOf(next.endpoint ?? "")) {
		throw new ImageConfigError("更换接口地址时请重新输入密钥，或先移除原密钥");
	}
	if (next.apiKey && !next.endpoint) throw new ImageConfigError("请先填写图像接口地址");
	return next;
}

export function saveImageConfig(patch: Record<string, unknown>) {
	return updateConfig(file, loadImageConfig, current => merge(current, patch));
}

/** Replace the whole config (hub sync): normalize from scratch, ignore what was stored. */
function normalizeImageConfig(input: Record<string, unknown>): ImageGenConfig {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new ImageConfigError("配置格式无效");
	const next: ImageGenConfig = {};
	if ("endpoint" in input) next.endpoint = endpointOf(input.endpoint);
	if ("model" in input) next.model = field(input.model, 256);
	if ("size" in input) {
		const size = field(input.size, 64).toLowerCase().replace(/\s*[x×]\s*/g, "x");
		if (size && size !== "auto" && !/^[1-9]\d{0,5}x[1-9]\d{0,5}$/.test(size)) {
			throw new ImageConfigError("尺寸请填写宽×高（如 1024x1024）、auto 或留空");
		}
		next.size = size;
	}
	if ("apiKey" in input) {
		const key = field(input.apiKey, 8192);
		if (key) next.apiKey = key;
	}
	if (next.apiKey && !next.endpoint) throw new ImageConfigError("请先填写图像接口地址");
	return next;
}

export function replaceImageConfig(input: Record<string, unknown>) {
	return updateConfig(file, loadImageConfig, () => normalizeImageConfig(input));
}
