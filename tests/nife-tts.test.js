import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import nifeTts from "../extensions/nife-tts.ts";
import { saveTtsConfig } from "../extensions/voice/tts.ts";
import { addTtsVoice, setRandomVoice } from "../extensions/voice/voices.ts";

function useAgentDir(t, dir) {
	const previous = process.env.NIFE_CODING_AGENT_DIR;
	t.after(() => {
		if (previous === undefined) delete process.env.NIFE_CODING_AGENT_DIR;
		else process.env.NIFE_CODING_AGENT_DIR = previous;
	});
	process.env.NIFE_CODING_AGENT_DIR = join(dir, "agent");
}

/** Run the extension against a mock api and hand back the tool it registered. */
function captureTool() {
	let tool;
	nifeTts({ registerTool: (registered) => { tool = registered; } });
	return tool;
}

/** A scratch project dir plus a mock TTS server that captures payloads and answers with fake WAV. */
async function mockTtsServer(t) {
	const hits = [];
	const server = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			hits.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
			res.writeHead(200, { "content-type": "audio/wav" });
			res.end(Buffer.from("RIFF-fake-wav-data"));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections?.();
		server.close();
	});
	return { hits, base: `http://127.0.0.1:${server.address().port}` };
}

test("the tts tool keeps a clean schema and carries the Drama-3 guidance in promptGuidelines", () => {
	const tool = captureTool();
	assert.equal(tool.name, "tts");
	assert.equal(tool.label, "tts");
	// The parameter schema stays minimal — the tagging craft is NOT in the tool definition.
	assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ["format", "text", "voice"]);
	// ...it lives in the system-prompt guidelines instead, where the model sees it before the call.
	const guidelines = tool.promptGuidelines.join("\n");
	assert.match(guidelines, /\[sighs\]/, "event tags are taught");
	assert.match(guidelines, /\[laughs\]/);
	assert.match(guidelines, /<\|speaker:0\|>/, "speaker tags are taught");
	assert.match(guidelines, /very start of a line/, "the line-start silence trap is warned about");
	assert.ok(tool.promptSnippet, "a prompt snippet is present");
	assert.match(tool.description, /Synthesize speech/);
	// no keys or endpoints are ever solicited in chat
	assert.match(tool.description, /Never ask for keys in chat/);
});

test("execute speaks with the default voice and returns a playable audio block saved under .gen/audio", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "nife-tts-tool-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	useAgentDir(t, dir);
	const { hits, base } = await mockTtsServer(t);

	await saveTtsConfig({ url: base, model: "fishaudio/drama-3", voice: "default", format: "wav", referenceMode: "auto" });
	await addTtsVoice({ id: "v1", name: "旁白·慕遥", refAudio: "https://s3fs.example/nife/tts-voices/v1.wav", refText: "让精致，融入日常", isDefault: true });

	const tool = captureTool();
	const project = join(dir, "project");
	const result = await tool.execute("call1", { text: "你好，世界。" }, undefined, undefined, { cwd: project });

	assert.equal(result.isError, undefined, "a successful call is not an error");
	const [textBlock, audioBlock] = result.content;
	// the model reads a text confirmation; the clip rides along as an audio block for the UI
	assert.equal(textBlock.type, "text");
	assert.match(textBlock.text, /旁白·慕遥/, "the voice that spoke is named");
	assert.match(textBlock.text, /\.gen\/audio\//);
	assert.equal(audioBlock.type, "audio");
	assert.equal(audioBlock.mimeType, "audio/wav");
	assert.equal(Buffer.from(audioBlock.data, "base64").toString(), "RIFF-fake-wav-data");
	// cloning: the library voice's public URL rides as ref_audio with its transcript
	assert.equal(hits.at(-1).input, "你好，世界。");
	assert.equal(hits.at(-1).ref_audio, "https://s3fs.example/nife/tts-voices/v1.wav");
	assert.equal(hits.at(-1).ref_text, "让精致，融入日常");
	assert.equal(hits.at(-1).response_format, "wav");
	assert.equal(hits.at(-1).model, "fishaudio/drama-3");
	assert.equal(hits.at(-1).max_new_tokens, 2048, "the default length cap is sent explicitly");
	// the clip is persisted under the project's .gen/audio
	const files = await readdir(join(project, ".gen", "audio"));
	assert.equal(files.length, 1);
	assert.match(files[0], /\.wav$/);
	assert.equal(result.details.bytes, "RIFF-fake-wav-data".length);
	assert.equal(result.details.voice, "旁白·慕遥");
});

test("a voice name selects that library voice over the default", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "nife-tts-voice-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	useAgentDir(t, dir);
	const { hits, base } = await mockTtsServer(t);

	await saveTtsConfig({ url: base, format: "wav", referenceMode: "auto" });
	await addTtsVoice({ id: "a", name: "甲", refAudio: "https://x/a.wav", refText: "aa", isDefault: true });
	await addTtsVoice({ id: "b", name: "乙", refAudio: "https://x/b.wav", refText: "bb" });

	const tool = captureTool();
	const result = await tool.execute("call1", { text: "换一个音色", voice: "乙" }, undefined, undefined, { cwd: dir });
	assert.equal(result.isError, undefined);
	assert.equal(hits.at(-1).ref_audio, "https://x/b.wav", "the named voice's reference is used");
	assert.equal(hits.at(-1).ref_text, "bb");
	assert.match(result.content[0].text, /乙/);
});

test("random voice omits voice and reference fields, and an explicit voice overrides the random setting", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "nife-tts-random-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	useAgentDir(t, dir);
	const { hits, base } = await mockTtsServer(t);

	await saveTtsConfig({ url: base, model: "fishaudio/drama-3", voice: "default", format: "wav", referenceMode: "auto" });
	await addTtsVoice({ id: "v1", name: "旁白·慕遥", refAudio: "https://s3fs.example/nife/tts-voices/v1.wav", refText: "让精致，融入日常", isDefault: true });

	const tool = captureTool();
	let result = await tool.execute("call1", { text: "随机来一段", voice: "random" }, undefined, undefined, { cwd: dir });
	assert.equal(result.isError, undefined);
	assert.equal(hits.at(-1).voice, undefined, "random voice omits the voice field");
	assert.equal(hits.at(-1).ref_audio, undefined, "random voice omits the reference");
	assert.equal(hits.at(-1).ref_text, undefined);
	assert.match(result.content[0].text, /随机音色/);

	// global random mode: omitting voice on the tool also omits voice/ref fields
	await setRandomVoice(true);
	result = await tool.execute("call2", { text: "再随机一段" }, undefined, undefined, { cwd: dir });
	assert.equal(result.isError, undefined);
	assert.equal(hits.at(-1).voice, undefined);
	assert.equal(hits.at(-1).ref_audio, undefined);
	assert.equal(hits.at(-1).ref_text, undefined);
	assert.match(result.content[0].text, /随机音色/);

	// an explicit library voice still overrides the random setting for this call
	result = await tool.execute("call3", { text: "用指定音色", voice: "旁白·慕遥" }, undefined, undefined, { cwd: dir });
	assert.equal(result.isError, undefined);
	assert.equal(hits.at(-1).ref_audio, "https://s3fs.example/nife/tts-voices/v1.wav");
	assert.equal(hits.at(-1).ref_text, "让精致，融入日常");
	assert.match(result.content[0].text, /旁白·慕遥/);
});

test("an unknown voice falls back to treating the value as a reference locator", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "nife-tts-loc-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	useAgentDir(t, dir);
	const { hits, base } = await mockTtsServer(t);
	await saveTtsConfig({ url: base, format: "wav", referenceMode: "auto" });

	const tool = captureTool();
	const result = await tool.execute("call1", { text: "x", voice: "https://x/custom.wav" }, undefined, undefined, { cwd: dir });
	assert.equal(result.isError, undefined);
	assert.equal(hits.at(-1).ref_audio, "https://x/custom.wav");
});

test("a missing endpoint surfaces the configuration failure, never a key request", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "nife-tts-noconf-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	useAgentDir(t, dir);
	// no tts url configured
	await saveTtsConfig({ model: "fishaudio/drama-3" });

	const tool = captureTool();
	const result = await tool.execute("call1", { text: "你好" }, undefined, undefined, { cwd: dir });
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /语音合成尚未配置/);
	assert.match(result.content[0].text, /文字转语音/);
	assert.equal(result.details, undefined);
});