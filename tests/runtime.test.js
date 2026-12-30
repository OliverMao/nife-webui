import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile, readFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ownerPid, sweepCacheTmp } from "../extensions/cache/temporary.ts";
import {
	VoiceSession,
	loadVoiceInputConfig,
	publicVoiceInputConfig,
	resolveVoiceInputConfig,
	saveVoiceInputConfig,
	transcribeWavWithOmni,
} from "../extensions/voice/voice-input.ts";
import {
	effectiveCloneMode,
	loadTtsConfig,
	localFileFingerprint,
	normalizeTtsConfig,
	referenceCacheValid,
	saveTtsConfig,
	synthesizeTts,
	uploadTtsReference,
	voiceNameForReference,
} from "../extensions/voice/tts.ts";
import { RemoteHost } from "../extensions/ssh/transport.ts";
import { stageReferenceForUpstream } from "../extensions/voice/synthesize.ts";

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
	const session = new class extends VoiceSession {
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

test("voice input settings round-trip the standalone record and merge concurrent updates", async t => {
	const dir = await scratch(t);
	const previous = process.env.NIFE_CODING_AGENT_DIR;
	t.after(() => {
		if (previous === undefined) delete process.env.NIFE_CODING_AGENT_DIR;
		else process.env.NIFE_CODING_AGENT_DIR = previous;
	});
	process.env.NIFE_CODING_AGENT_DIR = join(dir, "agent");
	await Promise.all([
		saveVoiceInputConfig({ url: "http://asr.invalid/v1", apiKey: "sk-test", model: "Qwen/Qwen3-Omni" }),
		assert.rejects(saveVoiceInputConfig({ url: 42 }), /url must be a string/),
		saveVoiceInputConfig({ language: "zh" }),
	]);
	const latest = await loadVoiceInputConfig();
	assert.equal(latest.url, "http://asr.invalid/v1");
	assert.equal(latest.apiKey, "sk-test");
	assert.equal(latest.model, "Qwen/Qwen3-Omni");
	assert.equal(latest.language, "zh");
	// the config rides in models.json's own voiceInput section, separate from the catalog
	const root = JSON.parse(await readFile(join(dir, "agent", "models.json"), "utf8"));
	assert.equal(root.voiceInput.model, "Qwen/Qwen3-Omni");
	assert.deepEqual(root.providers, {}, "the voice record never populates the provider catalog");
});

test("voice input resolves its own endpoint and transcribes with chat-completions audio parts", async t => {
	const dir = await scratch(t);
	const previous = process.env.NIFE_CODING_AGENT_DIR;
	t.after(() => {
		if (previous === undefined) delete process.env.NIFE_CODING_AGENT_DIR;
		else process.env.NIFE_CODING_AGENT_DIR = previous;
	});
	process.env.NIFE_CODING_AGENT_DIR = join(dir, "agent");
	// no catalog involved: the voiceInput record carries endpoint + key + model id itself
	const resolved = await resolveVoiceInputConfig(await saveVoiceInputConfig({
		url: "http://omni.invalid/v1",
		apiKey: "secret",
		model: "Qwen/Qwen3-Omni",
		language: "zh",
	}));
	assert.equal(resolved.model, "Qwen/Qwen3-Omni");
	assert.equal(resolved.endpoint, "http://omni.invalid/v1/chat/completions");
	assert.equal(resolved.apiKey, "secret");
	const previousFetch = globalThis.fetch;
	const requests = [];
	t.after(() => { globalThis.fetch = previousFetch; });
	globalThis.fetch = async (_url, init) => {
		requests.push(JSON.parse(init.body));
		if (requests.length === 1) {
			return { ok: false, status: 400, text: async () => JSON.stringify({ error: { message: "unsupported input_audio" } }) };
		}
		return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: " 你好世界 " } }] }) };
	};
	const text = await transcribeWavWithOmni(resolved, Buffer.alloc(100), "zh");
	assert.equal(text, "你好世界");
	assert.equal(requests.length, 2, "the model retries with audio_url when input_audio is rejected");
	assert.equal(requests[0].messages[0].content[1].type, "input_audio");
	assert.match(requests[0].messages[0].content[0].text, /ASR/);
	assert.match(requests[0].messages[0].content[0].text, /zh/);
	assert.equal(requests[1].messages[0].content[1].type, "audio_url");
	assert.match(requests[1].messages[0].content[1].audio_url.url, /^data:audio\/wav;base64,/);
	assert.equal(requests[1].model, "Qwen/Qwen3-Omni");
});

test("auto-language ASR prompt asks Omni to detect the language and transcribe faithfully", async t => {
	const dir = await scratch(t);
	const previous = process.env.NIFE_CODING_AGENT_DIR;
	t.after(() => {
		if (previous === undefined) delete process.env.NIFE_CODING_AGENT_DIR;
		else process.env.NIFE_CODING_AGENT_DIR = previous;
	});
	process.env.NIFE_CODING_AGENT_DIR = join(dir, "agent");
	const resolved = await resolveVoiceInputConfig(await saveVoiceInputConfig({
		url: "http://omni.invalid/v1",
		apiKey: "secret",
		model: "LFM3-Omni-2B",
		language: "auto",
	}));
	const previousFetch = globalThis.fetch;
	const requests = [];
	t.after(() => { globalThis.fetch = previousFetch; });
	globalThis.fetch = async (_url, init) => {
		requests.push(JSON.parse(init.body));
		return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: "你好世界" } }] }) };
	};
	const text = await transcribeWavWithOmni(resolved, Buffer.from("wav"), "auto");
	assert.equal(text, "你好世界");
	assert.equal(requests.length, 1);
	const prompt = requests[0].messages[0].content[0].text;
	assert.match(prompt, /ASR/);
	assert.match(prompt, /automatically detect the spoken language/i);
	assert.match(prompt, /faithfully and verbatim/i);
	assert.doesNotMatch(prompt, /verbatim into the spoken language/i, "auto must not pin one target language");
});

test("voice input configuration resolves its endpoint and never echoes the key", async t => {
	const dir = await scratch(t);
	const previous = process.env.NIFE_CODING_AGENT_DIR;
	t.after(() => {
		if (previous === undefined) delete process.env.NIFE_CODING_AGENT_DIR;
		else process.env.NIFE_CODING_AGENT_DIR = previous;
	});
	process.env.NIFE_CODING_AGENT_DIR = join(dir, "agent");
	const saved = await saveVoiceInputConfig({
		url: "http://asr.invalid/v1",
		apiKey: "sk-test",
		model: "Qwen/Qwen3-Omni",
		language: "zh",
	});
	assert.equal(saved.url, "http://asr.invalid/v1");
	assert.equal(saved.apiKey, "sk-test");
	const resolved = await resolveVoiceInputConfig(saved);
	assert.equal(resolved.endpoint, "http://asr.invalid/v1/chat/completions");
	assert.equal(resolved.model, "Qwen/Qwen3-Omni");
	assert.equal(resolved.apiKey, "sk-test");
	assert.equal(resolved.headers.Authorization, "Bearer sk-test");
	// the public config echoes the address but never the key
	const pub = await publicVoiceInputConfig(saved);
	assert.equal(pub.url, "http://asr.invalid/v1");
	assert.equal(pub.hasKey, true);
	assert.equal(pub.configured, true);
	assert.equal(pub.effective.endpoint, "http://asr.invalid/v1/chat/completions");
	// a blank key keeps the stored one; a missing model id is refused at resolve time
	const kept = await saveVoiceInputConfig({ apiKey: "  " });
	assert.equal(kept.apiKey, "sk-test");
	const noModel = await saveVoiceInputConfig({ model: "" });
	assert.equal(noModel.url, "http://asr.invalid/v1");
	await assert.rejects(resolveVoiceInputConfig(noModel), /缺少模型 id/);
	// without a url nothing is configured, and the report says so
	const empty = await saveVoiceInputConfig({ url: "", model: "" });
	const plain = await publicVoiceInputConfig(empty);
	assert.equal(plain.configured, false);
	assert.match(plain.error, /未配置/);
});

test("voice input audio rides inline base64 by default and the S3 URL only with the modelUrls switch", async t => {
	const dir = await scratch(t);
	const previous = process.env.NIFE_CODING_AGENT_DIR;
	t.after(() => {
		if (previous === undefined) delete process.env.NIFE_CODING_AGENT_DIR;
		else process.env.NIFE_CODING_AGENT_DIR = previous;
	});
	process.env.NIFE_CODING_AGENT_DIR = join(dir, "agent");
	const resolved = await resolveVoiceInputConfig(await saveVoiceInputConfig({
		url: "http://omni.invalid/v1",
		apiKey: "secret",
		model: "Qwen/Qwen3-Omni",
		language: "auto",
	}));
	// an upstream is configured, so only the switch decides whether the WAV rides as a URL
	const host = {
		port: 0,
		token: "test-token",
		publicUrls: new Map(),
		s3Config: {
			enabled: true,
			accessKey: "", secretKey: "", ttlDays: 7, maxMb: 256,
			modelUrls: false,
			upstream: { endpoint: "http://s3.invalid", bucket: "nife", region: "us-east-1", accessKey: "K", secretKey: "S" },
		},
	};
	const previousFetch = globalThis.fetch;
	const calls = [];
	const bodies = [];
	t.after(() => { globalThis.fetch = previousFetch; });
	globalThis.fetch = async (url, init) => {
		calls.push(String(url));
		if (String(url) === resolved.endpoint) {
			bodies.push(JSON.parse(init.body));
			return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: " 你好世界 " } }] }) };
		}
		if ((init?.method ?? "GET") === "PUT") return { ok: true, status: 200, text: async () => "" };
		throw new Error(`unexpected fetch to ${url}`);
	};
	// switch off: one inline base64 attempt and no S3 traffic at all
	const text = await transcribeWavWithOmni(resolved, Buffer.from("wav-one"), "zh", host);
	assert.equal(text, "你好世界");
	assert.equal(calls.length, 1, "no upstream upload is attempted while the switch is off");
	assert.equal(calls[0], resolved.endpoint);
	assert.equal(bodies[0].messages[0].content[1].type, "input_audio");
	assert.equal(Buffer.from(bodies[0].messages[0].content[1].input_audio.data, "base64").toString(), "wav-one");
	// switch on: the WAV rides to the upstream first and the request carries its public URL
	host.s3Config.modelUrls = true;
	const second = await transcribeWavWithOmni(resolved, Buffer.from("wav-two"), "zh", host);
	assert.equal(second, "你好世界");
	assert.equal(calls.length, 3);
	assert.match(calls[1], /^http:\/\/s3\.invalid\/nife\/voice-input\/[0-9a-f]{64}\.wav$/);
	assert.equal(calls[2], resolved.endpoint);
	const part = bodies[1].messages[0].content[1];
	assert.equal(part.type, "audio_url");
	assert.match(part.audio_url.url, /^http:\/\/s3\.invalid\/nife\/voice-input\/[0-9a-f]{64}\.wav$/);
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

test("TTS voice names are stable, locator-specific and server-safe", () => {
	const name = voiceNameForReference("/data/refs/My Voice #1.wav");
	assert.match(name, /^nife-my-voice-1-[0-9a-f]{8}$/);
	assert.equal(name, voiceNameForReference("/data/refs/My Voice #1.wav"));
	// the same basename in another directory is a different voice
	assert.notEqual(name, voiceNameForReference("/other/My Voice #1.wav"));
	// an unusable basename falls back to a safe placeholder
	assert.match(voiceNameForReference("???"), /^nife-reference-[0-9a-f]{8}$/);
	for (const source of [
		"C:\\Users\\alice\\recordings\\voice.wav",
		"\\\\server\\share\\alice\\voice.wav",
		"D:/recordings/alice\\voice.wav",
		"https://example.invalid/alice/voice.wav?next=/secret",
	]) assert.match(voiceNameForReference(source), /^nife-voice-[0-9a-f]{8}$/);
});

test("TTS invalidates directory-bearing Windows voice IDs without discarding provider IDs", async () => {
	const referenceAudio = "C:\\Users\\alice\\voice.wav";
	const config = { referenceAudio, referenceIdKind: "voice", referenceInputId: voiceNameForReference(referenceAudio) };
	const legacy = config.referenceInputId.replace("nife-voice-", "nife-c-users-alice-voice-");
	assert.equal(await referenceCacheValid({ ...config, referenceInputId: legacy }, "voice"), false);
	assert.equal(await referenceCacheValid(config, "voice"), true);
	assert.equal(await referenceCacheValid({ ...config, referenceInputId: "server-123" }, "voice"), true);
	assert.equal(await referenceCacheValid({ ...config, referenceIdKind: "upstream" }, "input-id"), false);
});

test("TTS replaces cached upstream URLs that contain local directory names", async t => {
	const referenceAudio = join(await scratch(t), "voice.wav");
	await writeFile(referenceAudio, "RIFF-fake");
	const config = {
		referenceAudio, referenceMode: "auto", referenceIdKind: "upstream",
		referenceFingerprint: await localFileFingerprint(referenceAudio),
		referenceInputId: "https://files.invalid/bucket/tts-ref/nife-c-users-alice-voice-12345678.wav?v=12345678",
	};
	const upstream = { endpoint: "https://files.invalid", bucket: "bucket", region: "test", accessKey: "fake", secretKey: "fake" };
	const previous = globalThis.fetch;
	t.after(() => { globalThis.fetch = previous; });
	const puts = [];
	globalThis.fetch = async (url, init) => {
		assert.equal(init.method, "PUT");
		puts.push(String(url));
		return new Response(null, { status: 200 });
	};
	const next = await stageReferenceForUpstream(upstream, config, {});
	assert.equal(puts.length, 1);
	assert.match(puts[0], /\/tts-ref\/nife-voice-[a-f0-9]{8}\.wav$/);
	assert.equal(next.referenceAudio.split("?")[0], puts[0]);
	await stageReferenceForUpstream(upstream, { ...config, referenceInputId: next.referenceAudio }, {});
	assert.equal(puts.length, 1);
});

test("TTS clone mode resolves explicit dialects, cached ids and the auto probe", async t => {
	// explicit modes need no probe; a cached id keeps the dialect it was uploaded with
	assert.equal(await effectiveCloneMode({ referenceMode: "voice", referenceAudio: "ref.wav", referenceInputId: "nife-ref", referenceIdKind: "voice" }), "voice");
	assert.equal(await effectiveCloneMode({ referenceMode: "inline", referenceAudio: "ref.wav" }), "inline");
	assert.equal(await effectiveCloneMode({ referenceMode: "auto", referenceAudio: "ref.wav", referenceInputId: "old-id", referenceIdKind: "input-id" }), "input-id");
	assert.equal(await effectiveCloneMode({ referenceMode: "auto" }), "");
	// url mode hands an http(s) locator to the TTS server untouched; a local path cannot use it
	assert.equal(await effectiveCloneMode({ referenceMode: "url", referenceAudio: "http://127.0.0.1:9077/uploads/ref.wav" }), "url");
	assert.equal(await effectiveCloneMode({ referenceMode: "url", referenceAudio: "ref.wav" }), "");
	// auto prefers a locator the server can fetch itself, over probing
	assert.equal(await effectiveCloneMode({ referenceMode: "auto", referenceAudio: "http://omni-auto.invalid/ref.wav" }), "url");
	const previous = globalThis.fetch;
	t.after(() => {
		globalThis.fetch = previous;
	});
	const calls = [];
	globalThis.fetch = async url => {
		calls.push(String(url));
		return { ok: true, headers: { get: () => "application/json" }, text: async () => '{"voices":["default"],"uploaded_voices":[]}' };
	};
	const probed = { referenceMode: "auto", referenceAudio: "ref.wav", url: "http://omni-probe.invalid" };
	assert.equal(await effectiveCloneMode(probed), "voice");
	// the probe result caches per origin: the second call makes no request
	assert.equal(await effectiveCloneMode(probed), "voice");
	assert.equal(calls.length, 1);
	assert.match(calls[0], /http:\/\/omni-probe\.invalid\/v1\/audio\/voices$/);
	// a server without the voice API keeps the legacy upload flow
	globalThis.fetch = async () => ({ ok: false, status: 404, headers: { get: () => "text/html" }, text: async () => "not found" });
	assert.equal(await effectiveCloneMode({ referenceMode: "auto", referenceAudio: "ref.wav", url: "http://legacy-probe.invalid" }), "input-id");
});

test("TTS voice cache invalidates when the local reference file changes", async t => {
	const dir = await scratch(t);
	const refFile = join(dir, "voice.wav");
	await writeFile(refFile, "RIFF-wav-data");
	const fingerprint = await localFileFingerprint(refFile);
	assert.ok(fingerprint);
	const config = { referenceAudio: refFile, referenceInputId: "nife-voice", referenceIdKind: "voice", referenceFingerprint: fingerprint };
	assert.equal(await referenceCacheValid(config, "voice"), true);
	// an in-place edit changes size/mtime and forces a re-upload of the same voice name
	await new Promise(resolve => setTimeout(resolve, 10));
	await writeFile(refFile, "RIFF-wav-data-longer");
	assert.notEqual(await localFileFingerprint(refFile), fingerprint);
	assert.equal(await referenceCacheValid(config, "voice"), false);
	// a dialect mismatch is invalid too, and URL references never fingerprint
	assert.equal(await referenceCacheValid({ ...config, referenceIdKind: "input-id" }, "voice"), false);
	assert.equal(await localFileFingerprint("https://example.com/ref.wav"), "");
});

test("TTS config validates referenceMode and drops cached uploads with the reference", async t => {
	const dir = await scratch(t);
	const previous = process.env.NIFE_CODING_AGENT_DIR;
	t.after(() => {
		if (previous === undefined) delete process.env.NIFE_CODING_AGENT_DIR;
		else process.env.NIFE_CODING_AGENT_DIR = previous;
	});
	process.env.NIFE_CODING_AGENT_DIR = join(dir, "agent");
	await assert.rejects(saveTtsConfig({ referenceMode: "telepathy" }), /referenceMode must be one of/);
	const saved = await saveTtsConfig({ url: "http://omni.invalid", referenceMode: "voice", referenceAudio: "voice.wav", referenceText: "hello" });
	assert.equal(saved.referenceMode, "voice");
	const withUpload = await saveTtsConfig({
		referenceInputId: "nife-voice-abcd1234",
		referenceIdKind: "voice",
		referenceFingerprint: "123:456",
	}, saved);
	assert.equal(withUpload.referenceIdKind, "voice");
	assert.equal(withUpload.referenceFingerprint, "123:456");
	// a different reference clears the cached voice, dialect and fingerprint together
	const changed = await saveTtsConfig({ referenceAudio: "other.wav" }, withUpload);
	assert.equal(changed.referenceInputId, "");
	assert.equal(changed.referenceIdKind, "");
	assert.equal(changed.referenceFingerprint, "");
	// hub sync payloads carry the new fields through normalizeTtsConfig
	assert.equal(normalizeTtsConfig({ url: "http://x.invalid", referenceMode: "INLINE" }).referenceMode, "inline");
	assert.equal(normalizeTtsConfig({}).referenceMode, "auto");
	assert.equal(normalizeTtsConfig({}).maxNewTokens, 2048);
	assert.equal(normalizeTtsConfig({ maxNewTokens: 0 }).maxNewTokens, 0);
	assert.throws(() => normalizeTtsConfig({ maxNewTokens: -1 }), /maxNewTokens must be an integer/);
	assert.throws(() => normalizeTtsConfig({ referenceMode: "nope" }), /referenceMode must be one of/);
});

test("TTS voice upload posts the multipart form to /v1/audio/voices", async t => {
	const dir = await scratch(t);
	const refFile = join(dir, "克隆 样本.wav");
	await writeFile(refFile, "RIFF-wav");
	const previousFetch = globalThis.fetch;
	t.after(() => {
		globalThis.fetch = previousFetch;
	});
	let seen = null;
	globalThis.fetch = async (url, init) => {
		seen = { url: String(url), init };
		return { ok: true, headers: { get: () => "application/json" }, text: async () => '{"success":true,"id":"NIFE-CLONED","voice":{}}' };
	};
	const config = { url: "http://omni-upload.invalid", apiKey: "k", referenceAudio: refFile, referenceText: "transcript", referenceMode: "voice" };
	const uploaded = await uploadTtsReference(config, "voice");
	assert.equal(uploaded.id, "nife-cloned");
	assert.equal(uploaded.kind, "voice");
	assert.equal(uploaded.expiresAt, "");
	assert.match(seen.url, /\/v1\/audio\/voices$/);
	assert.equal(seen.init.headers.Authorization, "Bearer k");
	assert.ok(seen.init.body instanceof FormData);
	assert.equal(seen.init.body.get("name"), voiceNameForReference(refFile));
	assert.equal(seen.init.body.get("consent"), "nife-webui");
	assert.equal(seen.init.body.get("ref_text"), "transcript");
	const sample = seen.init.body.get("audio_sample");
	assert.ok(sample instanceof Blob);
	assert.equal(sample.name, "克隆 样本.wav");
	assert.equal(sample.type, "audio/wav");
});

test("TTS synthesis carries the cloning payload of the resolved mode", async t => {
	const dir = await scratch(t);
	const refFile = join(dir, "ref.wav");
	await writeFile(refFile, "fake-wav-bytes");
	const previousFetch = globalThis.fetch;
	t.after(() => {
		globalThis.fetch = previousFetch;
	});
	const requests = [];
	globalThis.fetch = async (url, init) => {
		requests.push(init);
		return { ok: true, headers: { get: () => "audio/wav" }, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer };
	};
	const base = {
		url: "http://omni-synth.invalid", apiKey: "", model: "fishaudio/drama-3", voice: "default",
		format: "wav", speed: 1, xVectorOnlyMode: true, referenceAudio: refFile, referenceText: "参考文本",
	};
	const lastPayload = () => JSON.parse(requests.at(-1).body);
	// voice mode: the cached voice name replaces the speaker and ref_text rides along
	await synthesizeTts({ ...base, referenceMode: "voice", referenceInputId: "nife-ref-abcd1234", referenceIdKind: "voice" }, "你好");
	let payload = lastPayload();
	assert.equal(payload.voice, "nife-ref-abcd1234");
	assert.equal(payload.ref_text, "参考文本");
	assert.equal(payload.reference, undefined);
	// inline mode: the bytes travel with the request as a data URL
	await synthesizeTts({ ...base, referenceMode: "inline" }, "你好");
	payload = lastPayload();
	assert.equal(payload.ref_audio, `data:audio/wav;base64,${Buffer.from("fake-wav-bytes").toString("base64")}`);
	assert.equal(payload.ref_text, "参考文本");
	// url mode: the locator rides as ref_audio and the TTS server downloads it itself
	await synthesizeTts({ ...base, referenceMode: "url", referenceAudio: "http://127.0.0.1:9077/uploads/ref.wav" }, "你好");
	payload = lastPayload();
	assert.equal(payload.ref_audio, "http://127.0.0.1:9077/uploads/ref.wav");
	assert.equal(payload.ref_text, "参考文本");
	assert.equal(payload.voice, "default");
	// no reference at all: plain synthesis keeps the configured speaker
	await synthesizeTts({ ...base, referenceAudio: "", referenceText: "" }, "你好");
	payload = lastPayload();
	assert.equal(payload.voice, "default");
	assert.equal(payload.ref_audio, undefined);
	assert.equal(payload.reference, undefined);
	// legacy input-id mode keeps its own payload shape
	await synthesizeTts({ ...base, referenceMode: "input-id", referenceInputId: "inp-1", referenceIdKind: "input-id" }, "你好");
	payload = lastPayload();
	assert.deepEqual(payload.reference, { input_id: "inp-1" });
	assert.equal(payload.reference_text, "参考文本");
	assert.deepEqual(payload.audio_options, { x_vector_only_mode: true });
});

test("legacy standalone tts file is adopted into models.json and removed", async t => {
	const dir = await scratch(t);
	const previous = process.env.NIFE_CODING_AGENT_DIR;
	t.after(() => {
		if (previous === undefined) delete process.env.NIFE_CODING_AGENT_DIR;
		else process.env.NIFE_CODING_AGENT_DIR = previous;
	});
	const agentDir = join(dir, "agent");
	process.env.NIFE_CODING_AGENT_DIR = agentDir;
	await mkdir(join(dir, "webui"), { recursive: true });
	await writeFile(join(dir, "webui", "tts.json"), JSON.stringify({ url: "https://legacy.invalid", voice: "nova" }));
	// a catalog already exists: the adoption must keep the providers intact
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { openai: { models: [] } } }));
	const tts = await loadTtsConfig();
	assert.equal(tts.url, "https://legacy.invalid");
	assert.equal(tts.voice, "nova");
	const root = JSON.parse(await readFile(join(agentDir, "models.json"), "utf8"));
	assert.deepEqual(root.providers, { openai: { models: [] } }, "the catalog survived the adoption");
	assert.equal(root.tts.voice, "nova");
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
