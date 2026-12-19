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
 * Input pictures extend the same call: `images` (file paths or data: URLs) plus a `mode` -
 * "edit" (修改) follows the prompt as an instruction over the picture, "reference" (参考) draws
 * a new one from it. The OpenAI-compatible generations endpoint carries no picture at all, so
 * conditioned calls go to the backend's native surface instead - `{root}/api/inference/images/generate`
 * with `init_image`, `reference_images` and `workflow`, the root being the endpoint minus `/v1`,
 * which is how Unsloth Studio serves it - and a backend without that route (404/405) falls back
 * to the OpenAI-standard `POST /images/edits`. Pictures the user attaches in chat never reach a
 * tool as bytes, so the extension also banks every attachment of a prompt under
 * `~/.nife/cache/image-inbox` - outside every project, swept after a week - and hands the model
 * the paths in a hidden note: a `display: false` custom message stays out of the transcript while
 * still riding along to the model. That is what makes "edit the picture I just pasted" work end
 * to end.
 *
 * Unsloth Studio persists every picture its API renders in a gallery, even when the response
 * carried the bytes inline, so the library would slowly fill with pictures nife generated. Every
 * finished generation therefore deletes the records it created right away - by the ids the native
 * surface returns, or by prompt-and-time when the OpenAI-shaped response names none - and cleanup
 * runs on its own short timeout: best effort, never fatal, and a record that will not go is
 * reported instead of hidden.
 *
 * Configuration is conversational. The endpoint and the key may arrive as tool parameters, and
 * are then persisted to `image-gen.json` in the agent directory, so every later call needs
 * neither. A call that finds no configuration answers with what to ask the user for, and the
 * same call that carries the configuration already generates the image.
 */
import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "nife-coding-agent";
import { Type } from "typebox";

const TOOL_NAME = "image_gen";
const CONFIG_FILE = join(getAgentDir(), "image-gen.json");
/** Image generation is slow but bounded; a hung relay must not hold the turn open forever. */
const REQUEST_TIMEOUT_MS = 300_000;
/** Gallery cleanup is small bounded work on its own clock: the picture is already safe locally. */
const CLEANUP_TIMEOUT_MS = 30_000;
/** The model families bound condition pictures (qwen-image-2.1: 10 including the source); refuse extras, never truncate. */
const MAX_INPUT_IMAGES = 10;
/** The same ceiling the web UI puts on dropped files; a data URL rides along inside the JSON body. */
const MAX_INPUT_BYTES = 25 * 1024 * 1024;
/** The inbox is a landing pad, not storage: anything older than a week is swept on the next write. */
const INBOX_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Attached pictures are banked next to everything else nife keeps about the user, never inside a
 * project: the cache directory beside the agent directory (`~/.nife/cache/image-inbox`).
 */
const INBOX_DIR = join(dirname(getAgentDir()), "cache", "image-inbox");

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

/** The OpenAI edits endpoint: the base URL as given, with an image-edit path in place of any generations one. */
function editsUrl(endpoint: string): string {
	const base = endpoint.trim().replace(/\/+$/, "").replace(/\/images\/(generations|edits)$/, "");
	return `${base}/images/edits`;
}

/**
 * Unsloth Studio serves the native picture-conditioned API beside the OpenAI surface:
 * `{root}/api/inference/...` for a `{root}/v1` endpoint, whatever path prefix the app sits behind.
 */
function nativeRoot(endpoint: string): string {
	return endpoint
		.trim()
		.replace(/\/+$/, "")
		.replace(/\/images\/generations$/, "")
		.replace(/\/v1$/, "");
}

/**
 * Gallery links come back app-relative (`/api/...`) and the app may sit behind a path prefix, so
 * they are joined by hand: `new URL()` would resolve them against the origin and drop the prefix.
 */
function galleryUrl(root: string, url: string): string {
	if (/^https?:\/\//i.test(url)) return url;
	return `${root.replace(/\/+$/, "")}${url.startsWith("/") ? url : `/${url}`}`;
}

/** The gallery endpoint: Unsloth Studio lists pictures newest first there and deletes them per id. */
function galleryListUrl(root: string): string {
	return `${root.replace(/\/+$/, "")}/api/inference/images/gallery`;
}

/** A gallery record as far as cleanup cares: the id to delete, the prompt to match, the clock. */
interface GalleryRecord {
	id?: unknown;
	prompt?: unknown;
	enhanced_prompt?: unknown;
	created_at?: unknown;
}

/** What one cleanup pass managed to do: how many records went, how many were refused, none exists. */
interface GalleryPruneResult {
	deleted: number;
	failed: number;
	absent: boolean;
}

/**
 * Delete the gallery records a generation just created so the backend library stays free of
 * pictures nife generated. Known ids (the native surface returns them) go directly; otherwise the
 * newest records since `since` (epoch seconds, one second of grace) whose plain or enhanced prompt
 * matches are taken as ours. A backend without the gallery answers 404/405: nothing to clean.
 * Cleanup runs on its own short timeout - even if the turn ends the moment the picture is in
 * hand, the record goes - and is best effort: a refused delete is reported, never fatal.
 */
async function pruneGallery(
	root: string,
	apiKey: string,
	options: { ids?: string[]; prompt?: string; since?: number },
): Promise<GalleryPruneResult> {
	const headers = { authorization: `Bearer ${apiKey}` };
	const signal = AbortSignal.timeout(CLEANUP_TIMEOUT_MS);
	let ids = options.ids;
	if (!ids) {
		try {
			const listed = await fetch(`${galleryListUrl(root)}?limit=50`, { headers, signal });
			if (!listed.ok)
				return listed.status === 404 || listed.status === 405
					? { deleted: 0, failed: 0, absent: true }
					: { deleted: 0, failed: 1, absent: false };
			const json = (await listed.json()) as { images?: GalleryRecord[] };
			const since = (options.since ?? 0) - 1;
			ids = (json.images ?? [])
				.filter(
					(record) =>
						typeof record.id === "string" &&
						typeof record.created_at === "number" &&
						record.created_at >= since &&
						(record.prompt === options.prompt || record.enhanced_prompt === options.prompt),
				)
				.map((record) => record.id as string);
		} catch {
			return { deleted: 0, failed: 1, absent: false };
		}
	}
	let deleted = 0;
	let failed = 0;
	for (const id of ids) {
		try {
			const removed = await fetch(`${galleryListUrl(root)}/${encodeURIComponent(id)}`, { method: "DELETE", headers, signal });
			// 404 counts as gone: the record may already be absent, and a backend without the gallery has nothing to clean either way
			if (removed.ok || removed.status === 404) deleted += 1;
			else failed += 1;
		} catch {
			failed += 1;
		}
	}
	return { deleted, failed, absent: false };
}

/** FastAPI phrases failures as `{"detail": ...}`, the OpenAI surface as `{"error": {"message": ...}}`; show either. */
function errorDetail(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) return "";
	try {
		const json = JSON.parse(trimmed) as { detail?: unknown; error?: { message?: string } };
		if (typeof json.detail === "string") return json.detail.slice(0, 300);
		if (json.detail != null) return JSON.stringify(json.detail).slice(0, 300);
		if (json.error?.message) return json.error.message.slice(0, 300);
	} catch {
		// not JSON: the raw text is all there is
	}
	return trimmed.slice(0, 300);
}

/** `"1152x2048"` -> `{ width, height }`, the shape the native API wants; anything else is left to the backend. */
function parseSize(size: string | undefined): { width: number; height: number } | undefined {
	const match = /^(\d+)x(\d+)$/.exec(size?.trim() ?? "");
	if (!match) return undefined;
	const width = Number(match[1]);
	const height = Number(match[2]);
	return width > 0 && height > 0 ? { width, height } : undefined;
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

/** One `images` entry -> the data URL the native API accepts: a file is read and sniffed, a data URL passes through. */
async function toDataUrl(entry: string, cwd: string, index: number): Promise<string> {
	const text = entry.trim();
	if (/^data:/i.test(text)) {
		if (!/^data:image\/[a-z0-9.+-]+;base64,/i.test(text)) throw new Error(`images[${index}] is not an image data URL`);
		return text;
	}
	const file = isAbsolute(text) ? text : join(cwd, text);
	let bytes: Buffer;
	try {
		bytes = await readFile(file);
	} catch {
		throw new Error(`images[${index}] could not be read: ${file}`);
	}
	if (bytes.length === 0) throw new Error(`images[${index}] is empty: ${file}`);
	if (bytes.length > MAX_INPUT_BYTES) throw new Error(`images[${index}] is larger than ${MAX_INPUT_BYTES / 1024 / 1024}MB: ${file}`);
	const mimeType = sniffMime(bytes);
	if (!mimeType) throw new Error(`images[${index}] is not a png/jpeg/webp/gif picture: ${file}`);
	return `data:${mimeType};base64,${bytes.toString("base64")}`;
}

/** The OpenAI edits fallback sends real files, not data URLs. */
function dataUrlBlob(dataUrl: string): Blob {
	const match = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(dataUrl.trim());
	if (!match) throw new Error("image entry is not a data URL");
	return new Blob([Buffer.from(match[2], "base64")], { type: match[1] });
}

/** Sweep the inbox of anything older than a week; best effort, a failed sweep changes nothing. */
async function pruneInbox(directory: string): Promise<void> {
	const cutoff = Date.now() - INBOX_MAX_AGE_MS;
	const names = await readdir(directory).catch(() => [] as string[]);
	for (const name of names) {
		const file = join(directory, name);
		try {
			if ((await stat(file)).mtimeMs < cutoff) await rm(file, { force: true });
		} catch {
			// gone or unreadable: nothing to sweep
		}
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** `details` is required on every tool result; failures carry none. */
function failure(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined, isError: true };
}

export default function imageGen(api: ExtensionAPI): void {
	/**
	 * Pictures attached to a prompt never reach a tool as bytes, so bank them on disk first and
	 * hand the model the paths in a hidden note. `display: false` keeps the note out of the
	 * transcript (the web UI hides such rows) while the message still rides along to the model.
	 */
	api.on("before_agent_start", async (event) => {
		const attached = event.images;
		if (!attached || attached.length === 0) return;
		try {
			await mkdir(INBOX_DIR, { recursive: true });
			await pruneInbox(INBOX_DIR);
			const prefix = stamp();
			const paths: string[] = [];
			for (let index = 0; index < attached.length; index += 1) {
				const bytes = Buffer.from(attached[index].data, "base64");
				if (bytes.length === 0) continue;
				const mimeType = sniffMime(bytes) ?? attached[index].mimeType;
				const name = `${prefix}-${index + 1}.${EXTENSIONS[mimeType] ?? "png"}`;
				await writeFile(join(INBOX_DIR, name), bytes);
				paths.push(join(INBOX_DIR, name));
			}
			if (paths.length === 0) return;
			return {
				message: {
					customType: "image-inbox",
					content: `The user attached ${paths.length} image(s) to this message; they were saved to ${paths.join(", ")}. Pass those paths in image_gen's images parameter: mode "edit" treats the prompt as an instruction over the picture (修改), mode "reference" draws a new picture from it (参考). Refer to the inputs as Image 1, Image 2 in the prompt.`,
					display: false,
				},
			};
		} catch {
			return; // the inbox is a convenience: a failed write must never break the turn
		}
	});

	api.registerTool({
		name: TOOL_NAME,
		label: TOOL_NAME,
		description:
			"Generate an image from a text prompt with an OpenAI-compatible image API, or edit/reference input pictures. The picture is saved under .gen/image in the project and returned as an image. Pass images (local file paths or data: URLs) with mode \"edit\" to change a picture per the prompt, or mode \"reference\" to draw a new picture from them - pictures the user attaches in chat are banked under ~/.nife/cache/image-inbox and their paths are listed in a note. The endpoint and apiKey can be passed as parameters - they are then saved and every later call works without them. If the tool reports it is not configured, ask the user for the endpoint and the key and call it again with those parameters.",
		promptSnippet: "Generate an image from a prompt, or edit/reference input pictures (saved under .gen/image in the project)",
		promptGuidelines: [
			"When the user asks to draw, generate or create an image or picture, call image_gen with their description as the prompt.",
			"When the user asks to modify a picture - one they attached, one generated earlier under .gen/image, or a file they name - pass its path in images with mode \"edit\" and the requested change as the prompt.",
			"When the user supplies pictures as references for a new image, pass them in images with mode \"reference\"; refer to the inputs as Image 1, Image 2 in the prompt.",
			"Pictures attached to the user's message are banked under ~/.nife/cache/image-inbox automatically and listed in a note - use those paths in the images parameter.",
			"If image_gen reports that it is not configured, ask the user for the API endpoint and the key, then call image_gen again with the endpoint and apiKey parameters - they are saved for later calls.",
		],
		parameters: Type.Object({
			prompt: Type.String({
				description:
					"The image to generate, described in natural language; with images this is the edit instruction or the description of the new picture, referring to the inputs as Image 1, Image 2.",
			}),
			images: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"Input pictures: local file paths (project-relative or absolute) or data: URLs. The first is the picture the prompt works on; further ones are extra references (at most 10 in total).",
				}),
			),
			mode: Type.Optional(
				Type.Union([Type.Literal("edit"), Type.Literal("reference")], {
					description:
						"How to use the pictures: \"edit\" (修改) follows the prompt as an instruction over them; \"reference\" (参考) draws a new picture from them. Omitted: the backend chooses.",
				}),
			),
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

			const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
			const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
			const savedNote = settingsSaved && Object.keys(provided).length > 0 ? " The endpoint and key are saved for later calls." : "";
			/** One sentence for every network failure, timeouts included. */
			const unreachable = (error: unknown) => {
				const reason = combined.aborted && !signal?.aborted ? `timed out after ${REQUEST_TIMEOUT_MS / 1000}s` : errorMessage(error);
				return failure(`The image API could not be reached: ${reason}`);
			};
			/** Save the picture and shape the one result shape every path returns. */
			const finish = async (
				bytes: Buffer,
				mimeType: string,
				lead: string,
				extra?: Record<string, unknown>,
				pruned?: GalleryPruneResult,
			) => {
				const name = `${stamp()}-${slugify(params.prompt)}.${EXTENSIONS[mimeType] ?? "png"}`;
				const directory = join(ctx.cwd, ".gen", "image");
				await mkdir(directory, { recursive: true });
				const file = join(directory, name);
				await writeFile(file, bytes);
				// a clean gallery is the silent case; anything else the caller deserves to hear about
				const cleanupNote =
					pruned && !pruned.absent && (pruned.failed > 0 || pruned.deleted === 0)
						? pruned.failed > 0
							? ` Note: the backend refused to delete ${pruned.failed} gallery record(s); the picture may linger there.`
							: ` Note: no gallery record was found to delete; the backend may still hold the picture.`
						: "";
				return {
					content: [
						{ type: "text" as const, text: `${lead} saved to .gen/image/${name}.${savedNote}${cleanupNote}` },
						{ type: "image" as const, data: bytes.toString("base64"), mimeType },
					],
					details: {
						path: file,
						model: config.model,
						size: config.size,
						bytes: bytes.length,
						...extra,
						...(pruned && pruned.deleted > 0 ? { galleryPruned: pruned.deleted } : {}),
					},
				};
			};

			const rawImages: unknown = params.images;
			const imageList = (Array.isArray(rawImages) ? rawImages : rawImages == null ? [] : [rawImages]).filter(
				(entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
			);
			if (params.mode !== undefined && params.mode !== "edit" && params.mode !== "reference") {
				return failure(`mode must be "edit" or "reference" (got ${JSON.stringify(params.mode)}), or omit it and let the backend choose.`);
			}
			const mode = params.mode === "edit" || params.mode === "reference" ? params.mode : undefined;
			if (mode !== undefined && imageList.length === 0) {
				return failure(`mode "${mode}" needs at least one picture in the images parameter; drop the mode to generate from text alone.`);
			}
			if (imageList.length > MAX_INPUT_IMAGES) {
				return failure(`at most ${MAX_INPUT_IMAGES} input images are supported, got ${imageList.length}.`);
			}

			// the app root beside the API surface: the native generate route and the gallery live there
			const root = nativeRoot(endpoint);

			if (imageList.length === 0) {
				// ---- text to image: the OpenAI-compatible path, unchanged ----
				const startedAt = Math.floor(Date.now() / 1000);
				const body: Record<string, unknown> = { prompt: params.prompt, n: 1, response_format: "b64_json" };
				if (config.model) body.model = config.model;
				if (config.size) body.size = config.size;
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
					return unreachable(error);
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
				// the bytes are in hand: drop the gallery copy the backend persisted alongside them
				const pruned = await pruneGallery(root, apiKey, { prompt: params.prompt, since: startedAt });
				return finish(bytes, mimeType, "Generated image", undefined, pruned);
			}

			// ---- image-conditioned: edit (修改) or reference (参考) ----
			const dataUrls: string[] = [];
			for (let index = 0; index < imageList.length; index += 1) {
				try {
					dataUrls.push(await toDataUrl(imageList[index], ctx.cwd, index));
				} catch (error) {
					return failure(errorMessage(error));
				}
			}

			// The native surface first: it is the one that actually accepts pictures. A backend
			// without the route answers 404/405 and the OpenAI-standard edits endpoint takes over.
			const nativeBody: Record<string, unknown> = { prompt: params.prompt, init_image: dataUrls[0] };
			if (dataUrls.length > 1) nativeBody.reference_images = dataUrls.slice(1);
			if (mode) nativeBody.workflow = mode;
			Object.assign(nativeBody, parseSize(config.size) ?? {});
			let response: Response;
			try {
				response = await fetch(`${root}/api/inference/images/generate`, {
					method: "POST",
					headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
					body: JSON.stringify(nativeBody),
					signal: combined,
				});
			} catch (error) {
				return unreachable(error);
			}
			if (response.status !== 404 && response.status !== 405) {
				if (!response.ok) {
					const detail = errorDetail(await response.text().catch(() => ""));
					return failure(`The image API answered ${response.status}${detail ? `: ${detail}` : ""}`);
				}
				let json: { images?: { id?: unknown; url?: string; workflow?: string }[]; grid?: { id?: unknown } | null; detail?: unknown };
				try {
					json = (await response.json()) as typeof json;
				} catch {
					return failure("The image API answered with a body that is not JSON.");
				}
				const record = json?.images?.[0];
				if (!record?.url) return failure("The image API returned no picture.");
				let bytes: Buffer;
				let mimeType: string;
				try {
					const download = await fetch(galleryUrl(root, record.url), {
						headers: { authorization: `Bearer ${apiKey}` },
						signal: combined,
					});
					if (!download.ok) return failure(`The generated image could not be downloaded: the gallery answered ${download.status}.`);
					bytes = Buffer.from(await download.arrayBuffer());
					mimeType = sniffMime(bytes) ?? "image/png";
				} catch (error) {
					return failure(`The generated image could not be downloaded: ${errorMessage(error)}`);
				}
				if (bytes.length === 0) return failure("The image API returned no picture.");
				const workflow = record.workflow ?? mode;
				// the response names the persisted records: delete them before the turn moves on
				const ids = [record.id, json.grid?.id].filter((id): id is string => typeof id === "string");
				const pruned = await pruneGallery(root, apiKey, { ids });
				return finish(bytes, mimeType, workflow === "edit" ? "Edited image" : "Generated image", {
					workflow,
					inputImages: dataUrls.length,
				}, pruned);
			}

			// No native surface: the OpenAI-standard edits endpoint, best effort - one field per
			// picture, `image` for a single one and `image[]` for a set, the shape OpenAI documents.
			const startedAt = Math.floor(Date.now() / 1000);
			const form = new FormData();
			form.append("prompt", params.prompt);
			if (config.model) form.append("model", config.model);
			form.append("n", "1");
			try {
				if (dataUrls.length === 1) form.append("image", dataUrlBlob(dataUrls[0]), "image.png");
				else for (const dataUrl of dataUrls) form.append("image[]", dataUrlBlob(dataUrl), "image.png");
			} catch (error) {
				return failure(errorMessage(error));
			}
			try {
				response = await fetch(editsUrl(endpoint), {
					method: "POST",
					headers: { authorization: `Bearer ${apiKey}` },
					body: form,
					signal: combined,
				});
			} catch (error) {
				return unreachable(error);
			}
			if (!response.ok) {
				const detail = errorDetail(await response.text().catch(() => ""));
				return failure(`The image API answered ${response.status}${detail ? `: ${detail}` : ""}`);
			}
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
					if (!download.ok) return failure(`The generated image URL answered ${download.status}.`);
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
			// same hygiene as the other paths: a backend with a gallery loses the record right away
			const pruned = await pruneGallery(root, apiKey, { prompt: params.prompt, since: startedAt });
			return finish(bytes, mimeType, mode === "reference" ? "Generated image" : "Edited image", {
				workflow: mode ?? "edit",
				inputImages: dataUrls.length,
			}, pruned);
		},
	});
}