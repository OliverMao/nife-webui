import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile, readFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ownerPid, sweepCacheTmp } from "../extensions/cache/temporary.ts";
import { AsrSession, loadAsrConfig, saveAsrConfig } from "../extensions/voice/asr.ts";
import { loadTtsConfig, saveTtsConfig } from "../extensions/voice/tts.ts";
import { RemoteHost } from "../extensions/ssh/transport.ts";

async function scratch(t) {
	const dir = await mkdtemp(join(tmpdir(), "nife-tests-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

test("cache sweep only treats extension directory patterns as PID-owned", async t => {
	const dir = await scratch(t);
	assert.equal(ownerPid("123-abcdef01"), 123);
	assert.equal(ownerPid("askpass-123-abcdef"), 123);
	assert.equal(ownerPid("123-report.txt"), undefined);
	const file = join(dir, "12345-report.txt");
	await writeFile(file, "still in use");
	await Promise.all([sweepCacheTmp(dir), sweepCacheTmp(dir)]);
	assert.equal(await readFile(file, "utf8"), "still in use");
});

test("speech reconnect replays only undelivered words and stop runs once", async t => {
	let stops = 0;
	const session = new class extends AsrSession {
		async onStop() { stops++; }
		cleanup() {}
	}(16000);
	t.after(() => session.cancel());
	const frames = [];
	const client = () => Object.assign(new EventEmitter(), {
		writeHead() {}, write: frame => frames.push(frame), end() {},
	});
	session.final("first");
	session.attach(client());
	assert.match(frames.pop(), /id: 1\ndata: .*first/);
	session.final("next");
	frames.length = 0;
	session.attach(client(), 1);
	assert.equal(frames.length, 1);
	assert.match(frames[0], /id: 2\ndata: .*next/);
	await Promise.all([session.stop(), session.stop()]);
	assert.equal(stops, 1);
});

test("ASR settings merge concurrent updates and recover after a validation error", async t => {
	const dir = await scratch(t);
	const previous = process.env.NIFE_CODING_AGENT_DIR;
	t.after(() => {
		if (previous === undefined) delete process.env.NIFE_CODING_AGENT_DIR;
		else process.env.NIFE_CODING_AGENT_DIR = previous;
	});
	process.env.NIFE_CODING_AGENT_DIR = join(dir, "agent");
	await Promise.all([
		saveAsrConfig({ url: "wss://first.invalid" }),
		assert.rejects(saveAsrConfig({ protocol: "invalid" }), /unknown ASR/),
		saveAsrConfig({ language: "zh" }),
	]);
	const latest = await loadAsrConfig();
	assert.equal(latest.url, "wss://first.invalid");
	assert.equal(latest.language, "zh");
	// the config rides in models.json next to the catalog, not in a separate file
	const root = JSON.parse(await readFile(join(dir, "agent", "models.json"), "utf8"));
	assert.equal(root.asr.url, "wss://first.invalid");
});

test("TTS reference ids are scoped to their provider and stale uploads cannot replace new settings", async t => {
	const dir = await scratch(t);
	const previous = process.env.NIFE_CODING_AGENT_DIR;
	t.after(() => {
		if (previous === undefined) delete process.env.NIFE_CODING_AGENT_DIR;
		else process.env.NIFE_CODING_AGENT_DIR = previous;
	});
	process.env.NIFE_CODING_AGENT_DIR = join(dir, "agent");
	const first = await saveTtsConfig({ url: "https://first.invalid", referenceAudio: "voice.wav" });
	await saveTtsConfig({ referenceInputId: "one" }, first);
	assert.equal((await loadTtsConfig()).referenceInputId, "one");
	await Promise.all([
		saveTtsConfig({ url: "https://second.invalid" }),
		saveTtsConfig({ voice: "updated" }),
		saveTtsConfig({ referenceInputId: "old" }, first),
	]);
	const latest = await loadTtsConfig();
	assert.equal(latest.referenceInputId, "");
	assert.equal(latest.voice, "updated");
	assert.equal(latest.url, "https://second.invalid");
});

test("legacy standalone voice files are adopted into models.json and removed", async t => {
	const dir = await scratch(t);
	const previous = process.env.NIFE_CODING_AGENT_DIR;
	t.after(() => {
		if (previous === undefined) delete process.env.NIFE_CODING_AGENT_DIR;
		else process.env.NIFE_CODING_AGENT_DIR = previous;
	});
	const agentDir = join(dir, "agent");
	process.env.NIFE_CODING_AGENT_DIR = agentDir;
	await mkdir(join(dir, "webui"), { recursive: true });
	await writeFile(join(dir, "webui", "asr.json"), JSON.stringify({ url: "wss://legacy.invalid", language: "zh" }));
	await writeFile(join(dir, "webui", "tts.json"), JSON.stringify({ url: "https://legacy.invalid", voice: "nova" }));
	// a catalog already exists: the adoption must keep the providers intact
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { openai: { models: [] } } }));
	const asr = await loadAsrConfig();
	assert.equal(asr.url, "wss://legacy.invalid");
	assert.equal(asr.language, "zh");
	const tts = await loadTtsConfig();
	assert.equal(tts.url, "https://legacy.invalid");
	assert.equal(tts.voice, "nova");
	const root = JSON.parse(await readFile(join(agentDir, "models.json"), "utf8"));
	assert.deepEqual(root.providers, { openai: { models: [] } }, "the catalog survived the adoption");
	assert.equal(root.asr.url, "wss://legacy.invalid");
	assert.equal(root.tts.voice, "nova");
	await assert.rejects(readFile(join(dir, "webui", "asr.json")), { code: "ENOENT" });
	await assert.rejects(readFile(join(dir, "webui", "tts.json")), { code: "ENOENT" });
});

test("an unavailable SSH binary fails concurrent requests cleanly", async t => {
	const previous = process.env.NIFE_SSH_PATH;
	t.after(() => {
		if (previous === undefined) delete process.env.NIFE_SSH_PATH;
		else process.env.NIFE_SSH_PATH = previous;
	});
	process.env.NIFE_SSH_PATH = join(await scratch(t), "absent");
	const host = new RemoteHost("test", []);
	t.after(() => host.close());
	await Promise.all([assert.rejects(host.stat("/"), /ENOENT/), assert.rejects(host.stat("/"), /ENOENT/)]);
});
