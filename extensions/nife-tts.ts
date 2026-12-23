/**
 * nife-tts: speech synthesis as a first-party nife tool — the voice twin of `image_gen`.
 *
 * One tool, `tts`, speaks text through the configured Drama-3 endpoint and saves the clip under
 * `.gen/audio` in the project. It reuses the exact orchestration the WebUI preview runs
 * (`synthesizeSpeech`): the voice library supplies the cloning reference (an upstream public URL the
 * TTS server downloads itself), a local reference is staged to the object store once when an upstream
 * exists (voice delivery is always URL-based, never gated by modelUrls), and a stale
 * reference is re-uploaded and retried. So agent speech and the settings preview never diverge.
 *
 * The result mirrors image_gen's: a text confirmation plus the audio itself as a content block, so
 * nife-webui renders a playable clip under the tool row. The model never sees the audio bytes —
 * nife strips non-text blocks from tool results before the next request — it only reads the
 * confirmation. Nothing about the call is streamed or narrated in between.
 *
 * How the text is shaped for expressive delivery (Drama-3 event/emotion tags, speaker tags, the
 * line-start silence trap) is guidance for the model, so it lives in `promptGuidelines` — injected
 * into the system prompt while this tool is active — not in the tool's parameter schema, which stays
 * a clean `text`/`voice`/`format`.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "nife-coding-agent";
import { Type } from "typebox";
import { parseS3ConfigRecord, type S3Config } from "./files/s3.ts";
import { synthesizeSpeech } from "./voice/synthesize.ts";
import { loadTtsVoices } from "./voice/voices.ts";

const TOOL_NAME = "tts";

const NOT_CONFIGURED = "语音合成尚未配置：需要 TTS 接口地址与 API Key（在「设置 → 文字转语音」填写，或通过「设置 → 同步」从服务端 models.json 拉取）。请勿在聊天中发送密钥。";

/** Result container per audio mime type; the configured format is the fallback when the server is vague. */
const AUDIO_EXTENSIONS: Record<string, string> = {
	"audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/vnd.wave": "wav",
	"audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/x-mpeg-3": "mp3",
	"audio/mp4": "m4a", "audio/aac": "aac", "audio/opus": "opus", "audio/ogg": "ogg",
	"audio/flac": "flac", "audio/x-flac": "flac",
};

function audioExtension(contentType: string, format?: string): string {
	const base = (contentType || "").split(";")[0].trim().toLowerCase();
	if (AUDIO_EXTENSIONS[base]) return AUDIO_EXTENSIONS[base];
	const fmt = (format || "").trim().toLowerCase();
	return fmt && /^[a-z0-9]+$/.test(fmt) ? fmt : "wav";
}

function stamp(): string {
	const now = new Date();
	const part = (value: number) => String(value).padStart(2, "0");
	return `${now.getFullYear()}${part(now.getMonth() + 1)}${part(now.getDate())}-${part(now.getHours())}${part(now.getMinutes())}${part(now.getSeconds())}`;
}

/** File names stay readable: the first words of the text, separators folded to dashes. */
function slugify(text: string): string {
	const slug = text
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return slug || "speech";
}

/**
 * The S3 store config from the WebUI prefs, so a local reference can be staged to its upstream like
 * the bridge does. Absent or disabled returns null; synthesis then still works for URL references
 * (the voice library's), which is the common case.
 */
async function loadUpstreamS3Config(): Promise<S3Config | null> {
	try {
		const raw = JSON.parse(await readFile(join(getAgentDir(), "webui.json"), "utf8")) as { s3?: unknown };
		const config = parseS3ConfigRecord(raw.s3);
		return config.enabled ? config : null;
	} catch {
		return null;
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** `details` is required on every tool result; failures carry none. */
function failure(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined, isError: true };
}

export default function nifeTts(api: ExtensionAPI): void {
	api.registerTool({
		name: TOOL_NAME,
		label: TOOL_NAME,
		description:
			"Synthesize speech from text with the configured voice and return a playable audio clip, saved under .gen/audio in the project. The voice comes from the voice library or a random speaker: pass a library voice name in `voice` to pick one, pass `random` (or 随机) for a random voice, or omit it to follow the configured voice/random selection. You pass only the text, never audio. Optionally set an audio `format`. The spoken text may carry inline Drama-3 event/emotion tags for expressive delivery (see the guidelines). If configuration is missing, direct the user to WebUI Settings → 文字转语音. Never ask for keys in chat.",
		promptSnippet: "Synthesize speech from text with the configured voice or random speaker (saved under .gen/audio in the project)",
		promptGuidelines: [
			"When the user asks you to speak, read something aloud, synthesize or voice speech, or when a reply of yours is meant to be heard, call tts with the text.",
			"Drama-3 expressive delivery is controlled only through the input text: you may weave in short natural-language event/emotion descriptors in square brackets where they belong — [sighs], [laughs], [laughing], [whisper], [angry], [excited], [pause]. There is no fixed tag list; any short descriptor is accepted, and wording close to Fish Audio's documented tags works best.",
			"Never place a tag or filler word at the very start of a line — it tends to render just the first word or event and then emit silence until max_new_tokens. Keep tags and fillers mid-sentence, where they render reliably.",
			"When the user asks for a random voice, or no voice is specified and a fresh speaker is wanted, pass voice: \"random\" (or 随机); omitting voice follows the saved configuration.",
			"For multiple speakers (up to 16), prefix each speaker's lines with the special tokens <|speaker:0|> … <|speaker:15|>, e.g. '<|speaker:0|>你好。<|speaker:1|>早安。'; text without a leading speaker tag is spoken by speaker 0.",
			"For long narration the bridge requests up to max_new_tokens (default 2048 frames, about 95 s of Drama-3 speech); split very long text into paragraphs or let streaming chunk it automatically.",
			"The reference voice (from the voice library) implicitly shapes delivery — an expressive or pause-heavy reference carries over — but it is not targeted control. Add tags only when they fit the context and keep the spoken text natural.",
			"The clip comes back as a playable audio block in the UI and is saved under .gen/audio; the model only sees the text confirmation. Missing configuration goes to Settings → 文字转语音, never a key request in chat.",
		],
		parameters: Type.Object({
			text: Type.String({
				description:
					"The text to speak. May include inline Drama-3 event/emotion tags (e.g. [sighs], [laughs], [pause]) to shape delivery — keep them mid-sentence, never at the very start of a line.",
			}),
			voice: Type.Optional(Type.String({
				description:
					"Voice to speak with: a voice-library name (e.g. 旁白·慕遥), a reference-audio locator (URL or local path), or \"random\"/随机 for a random voice. Omitted: follow the saved voice or random selection.",
			})),
			format: Type.Optional(Type.String({
				description: "Audio format for the result, e.g. wav, mp3, opus, flac. Omitted: the configured format.",
			})),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const text = typeof params.text === "string" ? params.text.trim() : "";
			if (!text) return failure("text is empty — pass the text to speak in the text parameter.");
			try {
				// A requested voice: a library name resolves to its reference, anything else is a locator.
				let referenceAudio: string | undefined;
				let referenceText: string | undefined;
				let voiceLabel = "";
				const wanted = typeof params.voice === "string" ? params.voice.trim() : "";
				const wantsRandom = /^(?:random|随机|随机音色)$/i.test(wanted);
				if (wanted && !wantsRandom) {
					const voices = await loadTtsVoices();
					const match = voices.voices.find((voice) => voice.name === wanted || voice.id === wanted);
					if (match) {
						referenceAudio = match.refAudio;
						referenceText = match.refText;
						voiceLabel = match.name;
					} else {
						referenceAudio = wanted;
					}
				}
				const format = typeof params.format === "string" ? params.format.trim() : "";
				const s3Config = await loadUpstreamS3Config();
				const result = await synthesizeSpeech(text, {
					s3Config,
					referenceAudio,
					referenceText,
					...(wantsRandom ? { randomVoice: true } : {}),
					format: format || undefined,
				});
				const extension = audioExtension(result.contentType, format);
				const name = `${stamp()}-${slugify(text)}.${extension}`;
				const directory = join(ctx.cwd, ".gen", "audio");
				await mkdir(directory, { recursive: true });
				const file = join(directory, name);
				await writeFile(file, result.audio);
				const voice = voiceLabel || result.voiceName || "the configured voice";
				const mimeType = result.contentType.split(";")[0].trim() || "audio/wav";
				return {
					content: [
						{ type: "text" as const, text: `Speech synthesized with ${voice} and saved to .gen/audio/${name}` },
						// The tool-result content type only names text and image blocks, but nife carries any
						// JSON block through at runtime — the model path strips non-text, the transcript and the
						// WebUI keep it — so the speech clip rides the same slot as image_gen's pictures. The cast
						// satisfies the nominal type; the block is an audio clip the WebUI renders as a player.
						{ type: "audio", data: result.audio.toString("base64"), mimeType } as unknown as { type: "image"; data: string; mimeType: string },
					],
					details: { path: file, voice, format: extension, bytes: result.audio.length },
				};
			} catch (error) {
				const message = errorMessage(error);
				if (/not configured/i.test(message)) return failure(NOT_CONFIGURED);
				return failure(`Speech synthesis failed: ${message}`);
			}
		},
	});
}