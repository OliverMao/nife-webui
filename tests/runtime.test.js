import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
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
	const file = join(await scratch(t), "asr.json");
	await Promise.all([
		saveAsrConfig(file, { url: "wss://first.invalid" }),
		assert.rejects(saveAsrConfig(file, { protocol: "invalid" }), /unknown ASR/),
		saveAsrConfig(file, { language: "zh" }),
	]);
	const latest = await loadAsrConfig(file);
	assert.equal(latest.url, "wss://first.invalid");
	assert.equal(latest.language, "zh");
});

test("TTS reference ids are scoped to their provider and stale uploads cannot replace new settings", async t => {
	const file = join(await scratch(t), "tts.json");
	const first = await saveTtsConfig(file, { url: "https://first.invalid", referenceAudio: "voice.wav" });
	await saveTtsConfig(file, { referenceInputId: "one" }, first);
	assert.equal((await loadTtsConfig(file)).referenceInputId, "one");
	await Promise.all([
		saveTtsConfig(file, { url: "https://second.invalid" }),
		saveTtsConfig(file, { voice: "updated" }),
		saveTtsConfig(file, { referenceInputId: "old" }, first),
	]);
	const latest = await loadTtsConfig(file);
	assert.equal(latest.referenceInputId, "");
	assert.equal(latest.voice, "updated");
	assert.equal(latest.url, "https://second.invalid");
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
