/**
 * nife-image-gen: image generation as a first-party nife tool.
 *
 * One tool, `image_gen`, calls an OpenAI-compatible image API
 * (`POST {endpoint}/images/generations`) and saves the picture under `.gen/image` in the project
 * directory. The request asks for inline base64 (`response_format: "b64_json"`) by default:
 * backends behind a proxy frequently answer with a download URL whose host the proxy never
 * exposes (the API path works, the link 404s), so the reliable shape is the picture carried in
 * the JSON itself. A provider that rejects the field gets one retry without it, and a `url`
 * response is still downloaded as a fallback. The transcript sees a single clean step: the result
 * is the image itself - nife-webui renders image blocks of tool results as thumbnails that open
 * full size on a click - plus the saved path. Nothing about the call is streamed or narrated in
 * between.
 *
 * Configuration is conversational. The endpoint and the key may arrive as tool parameters, and
 * are then persisted to `image-gen.json` in the agent directory, so every later call needs
 * neither. A call that finds no configuration answers with what to ask the user for, and the
 * same call that carries the configuration already generates the image.
 */
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "nife-coding-agent";
import { Type } from "typebox";

const TOOL_NAME = "image_gen";
const CONFIG_FILE = join(getAgentDir(), "image-gen.json");
/** Image generation is slow but bounded; a hung relay must not hold the turn open forever. */
const REQUEST_TIMEOUT_MS = 300_000;

interface ImageGenConfig {
	endpoint?: string;
	apiKey?: string;
	model?: string;
	size?: string;
}

const NOT_CONFIGURED = `${TOOL_NAME} is not fully configured: it needs an image API endpoint and a key. Ask the user for: 1) endpoint - the base URL of an OpenAI-compatible image API (for example https://api.openai.com/v1); 2) apiKey - the API key for that endpoint; 3) optionally the model name and the image size. When the user replies, call ${TOOL_NAME} again with the same prompt plus the endpoint and apiKey parameters (and model/size if given): the values are saved for all later calls, and that call generates the image.`;

async function loadConfig(): Promise<ImageGenConfig> {
	try {
		const parsed = JSON.parse(await readFile(CONFIG_FILE, "utf8")) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as ImageGenConfig) : {};
	} catch {
		return {};
	}
}

async function saveConfig(config: ImageGenConfig): Promise<void> {
	await mkdir(dirname(CONFIG_FILE), { recursive: true });
	await writeFile(CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`, "utf8");
	// best effort: the key should not be world readable, but a platform without chmod is not a failure
	await chmod(CONFIG_FILE, 0o600).catch(() => {});
}

/** The generations endpoint: the base URL as given, or `/images/generations` appended to it. */
function generationsUrl(endpoint: string): string {
	const base = endpoint.trim().replace(/\/+$/, "");
	return /\/images\/generations$/.test(base) ? base : `${base}/images/generations`;
}

function stamp(): string {
	const now = new Date();
	const part = (value: number) => String(value).padStart(2, "0");
	return `${now.getFullYear()}${part(now.getMonth() + 1)}${part(now.getDate())}-${part(now.getHours())}${part(now.getMinutes())}${part(now.getSeconds())}`;
}

/** File names stay readable: the first words of the prompt, separators folded to dashes. */
function slugify(prompt: string): string {
	const slug = prompt
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return slug || "image";
}

/** Providers label their bytes rarely correctly; the first bytes of the picture say it truly. */
function sniffMime(bytes: Buffer): string | undefined {
	if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
	if (bytes.length >= 6 && bytes.subarray(0, 6).toString("latin1").startsWith("GIF8")) return "image/gif";
	if (bytes.length >= 12 && bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
	return undefined;
}

const EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** `details` is required on every tool result; failures carry none. */
function failure(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined, isError: true };
}

export default function imageGen(api: ExtensionAPI): void {
	api.registerTool({
		name: TOOL_NAME,
		label: TOOL_NAME,
		description:
			"Generate an image from a text prompt with an OpenAI-compatible image API. The picture is saved under .gen/image in the project and returned as an image. The endpoint and apiKey can be passed as parameters - they are then saved and every later call works without them. If the tool reports it is not configured, ask the user for the endpoint and the key and call it again with those parameters.",
		promptSnippet: "Generate an image from a text prompt (saved under .gen/image in the project)",
		promptGuidelines: [
			"When the user asks to draw, generate or create an image or picture, call image_gen with their description as the prompt.",
			"If image_gen reports that it is not configured, ask the user for the API endpoint and the key, then call image_gen again with the endpoint and apiKey parameters - they are saved for later calls.",
		],
		parameters: Type.Object({
			prompt: Type.String({ description: "The image to generate, described in natural language." }),
			endpoint: Type.Optional(Type.String({ description: "Base URL of an OpenAI-compatible image API, for example https://api.openai.com/v1. Saved as the default when given." })),
			apiKey: Type.Optional(Type.String({ description: "API key for the image endpoint. Saved as the default when given." })),
			model: Type.Optional(Type.String({ description: "Image model name, for example dall-e-3 or gpt-image-1. Saved as the default when given." })),
			size: Type.Optional(Type.String({ description: "Image size, for example 1024x1024. Saved as the default when given." })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const saved = await loadConfig();
			const provided: ImageGenConfig = {};
			for (const key of ["endpoint", "apiKey", "model", "size"] as const) {
				const value = typeof params[key] === "string" ? (params[key] as string).trim() : "";
				if (value) provided[key] = value;
			}
			const config: ImageGenConfig = { ...saved, ...provided };
			// the note below may claim the settings were saved, so only claim it when they were
			const settingsSaved =
				Object.keys(provided).length === 0 || (await saveConfig(config).then(() => true).catch(() => false));
			if (!config.endpoint || !config.apiKey) return failure(NOT_CONFIGURED);
			// captured as plain consts: the narrowing does not survive into the send() closure
			const endpoint = config.endpoint;
			const apiKey = config.apiKey;

			const body: Record<string, unknown> = { prompt: params.prompt, n: 1, response_format: "b64_json" };
			if (config.model) body.model = config.model;
			if (config.size) body.size = config.size;
			const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
			const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
			const send = () =>
				fetch(generationsUrl(endpoint), {
					method: "POST",
					headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
					body: JSON.stringify(body),
					signal: combined,
				});
			let response: Response;
			let detail = "";
			try {
				response = await send();
				if (!response.ok) {
					detail = (await response.text().catch(() => "")).slice(0, 400);
					// A download URL is often unreachable from here - a proxy exposes the API path
					// but not the backend's link host - which is why the request asks for inline
					// base64. A provider that does not know the field (its message may not even
					// name it) gets one retry without it; the URL branch below covers that shape.
					if (response.status < 500 && "response_format" in body) {
						delete body.response_format;
						response = await send();
						if (!response.ok) detail = (await response.text().catch(() => "")).slice(0, 400);
					}
				}
			} catch (error) {
				const reason = combined.aborted && !signal?.aborted ? `timed out after ${REQUEST_TIMEOUT_MS / 1000}s` : errorMessage(error);
				return failure(`The image API could not be reached: ${reason}`);
			}
			if (!response.ok) return failure(`The image API answered ${response.status}${detail ? `: ${detail}` : ""}`);
			let json: { data?: { b64_json?: string; url?: string }[]; error?: { message?: string } };
			try {
				json = (await response.json()) as typeof json;
			} catch {
				return failure("The image API answered with a body that is not JSON.");
			}
			const item = json?.data?.[0];
			let bytes: Buffer | undefined;
			let mimeType = "";
			if (item?.b64_json) {
				bytes = Buffer.from(item.b64_json, "base64");
				mimeType = sniffMime(bytes) ?? "image/png";
			} else if (item?.url) {
				try {
					const download = await fetch(item.url, { signal: combined });
					if (!download.ok)
						return failure(
							`The generated image URL answered ${download.status} - download links are often not exposed through a proxy, and the request already asked for inline base64; this provider returned a link anyway.`,
						);
					bytes = Buffer.from(await download.arrayBuffer());
					mimeType = sniffMime(bytes) ?? download.headers.get("content-type")?.split(";")[0]?.trim() ?? "image/png";
				} catch (error) {
					return failure(`The generated image URL could not be downloaded: ${errorMessage(error)}`);
				}
			}
			if (!bytes || bytes.length === 0) {
				const reason = json?.error?.message ?? "the response carried no image";
				return failure(`The image API returned no picture: ${reason}`);
			}

			const name = `${stamp()}-${slugify(params.prompt)}.${EXTENSIONS[mimeType] ?? "png"}`;
			const directory = join(ctx.cwd, ".gen", "image");
			await mkdir(directory, { recursive: true });
			const file = join(directory, name);
			await writeFile(file, bytes);
			const savedNote = settingsSaved && Object.keys(provided).length > 0 ? " The endpoint and key are saved for later calls." : "";
			return {
				content: [
					{ type: "text", text: `Generated image saved to .gen/image/${name}.${savedNote}` },
					{ type: "image", data: bytes.toString("base64"), mimeType },
				],
				details: { path: file, model: config.model, size: config.size, bytes: bytes.length },
			};
		},
	});
}