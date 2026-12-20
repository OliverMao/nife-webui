import test from "node:test";
import assert from "node:assert/strict";

// The bridge reads these when loaded. No browser or live service is needed for the controller.
globalThis.location = { search: "", pathname: "/" };
globalThis.sessionStorage = { getItem: () => null };
const { createAgentVoice, monitorSpeech } = await import("../web/src/agent-voice.js");

const { speechCandidate, createEchoGuard, isInterruption } = await import("../web/src/speech-guard.js");

// A voiced vowel with moving fundamental and harmonics, sampled in the same 200 ms
// chunks as the worklet. These samples are enough to exercise the candidate detector.
function vowel(rate = 16000) {
	return Int16Array.from({ length: rate / 5 }, (_, i) => {
		const t = i / rate;
		const phase = 2 * Math.PI * (150 * t + 160 * t ** 2);
		return Math.round(4000 * (Math.sin(phase) + 0.7 * Math.sin(phase * 3) + 0.3 * Math.sin(phase * 5)));
	});
}

function fixture(t, busy = false, options = {}) {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	const state = { active: false, muted: false, phase: "idle" };
	const sent = [];
	const clients = [];
	const errors = [];
	const silence = t.mock.fn();
	const voice = createAgentVoice(state, {
		busy: () => busy,
		canInterrupt: () => false,
		...options,
		delay: () => 1500,
		submit: phrase => { sent.push(phrase); busy = true; },
		silence,
		error: message => errors.push(message),
		join: (a, b) => a + b,
		makeClient(handlers) {
			const client = {
				sampleRate: 24000,
				...handlers,
				async start(capture) {
					this.capture = capture;
					this.state = "listening";
					handlers.onState("listening");
				},
				async stop() { this.state = "stopping"; handlers.onState("stopping"); },
				cancel: t.mock.fn(),
			};
			clients.push(client);
			return client;
		},
	});
	voice.start();
	return { voice, state, clients, sent, silence, errors, settle() { busy = false; voice.sync(); } };
}

test("speech extends a stale partial deadline and the final correction is submitted once", async t => {
	const { voice, clients: [asr], sent, state } = fixture(t);
	asr.onPartial("测");
	t.mock.timers.tick(1400);
	asr.onLevel(0.09);
	t.mock.timers.tick(1400);
	assert.equal(state.phase, "listening");
	t.mock.timers.tick(100);
	assert.equal(state.phase, "stopping");
	asr.onFinal("测试");
	await asr.onClosed();
	await asr.onClosed();
	assert.deepEqual(sent, ["测试"]);
	assert.equal(state.phase, "idle");
	voice.hangup();
});

test("mute and hangup reject late partials, finalization and device callbacks", async t => {
	const { voice, clients, sent, state } = fixture(t);
	clients[0].onPartial("old");
	voice.toggleMute();
	assert.equal(clients[0].cancel.mock.callCount(), 1);
	voice.toggleMute();
	clients[0].onFinal("stale");
	await clients[0].onClosed();
	assert.equal(state.caption, "");
	clients[1].onPartial("new");
	t.mock.timers.tick(1500);
	voice.hangup();
	await clients[1].onClosed();
	assert.equal(state.active, false);
	assert.deepEqual(sent, []);
});

test("editing pauses auto-send and submits only the corrected phrase once", async t => {
	const { voice, state, clients, sent, settle } = fixture(t);
	const [old] = clients;
	old.onPartial("帮我删除文件");
	voice.revise();
	assert.equal(old.cancel.mock.callCount(), 1);
	assert.equal(state.phase, "editing");
	assert.equal(state.deadline, 0);
	state.caption = "怎么删除文件？";
	old.onFinal("迟到的识别结果");
	await old.onClosed();
	t.mock.timers.tick(20000);
	voice.sync();
	assert.deepEqual(sent, []);
	assert.equal(clients.length, 1);
	await Promise.all([voice.finish(), voice.finish()]);
	assert.deepEqual(sent, ["怎么删除文件？"]);
	settle();
	assert.equal(state.phase, "listening");
});

test("retry discards the previous recognition, including its pending timer", async t => {
	const { voice, state, clients, sent } = fixture(t);
	clients[0].onPartial("旧内容");
	voice.retry();
	t.mock.timers.tick(2000);
	assert.equal(state.phase, "listening");
	assert.equal(state.caption, "");
	clients[1].onFinal("新内容");
	await clients[0].onClosed();
	await clients[1].onClosed();
	assert.deepEqual(sent, ["新内容"]);
});

test("failed recognition and switching to settings preserve unfinished speech for review", async t => {
	const { voice, state, clients, sent } = fixture(t);
	clients[0].onPartial("我的问题");
	clients[0].onError("connection interrupted");
	assert.equal(state.phase, "editing");
	assert.equal(state.caption, "我的问题");
	voice.retry();
	clients[1].onFinal("我说的是这个");
	voice.pause();
	await clients[1].onClosed();
	assert.equal(state.phase, "editing");
	assert.equal(state.caption, "我说的是这个");
	assert.deepEqual(sent, []);
	voice.hangup();
	voice.finish();
	assert.deepEqual(sent, []);
});

test("a playback-only command is handled without starting another model turn", async t => {
	const { clients, sent, silence } = await probeFixture(t);
	clients[0].onFinal("别读了。");
	await clients[0].onClosed();
	assert.equal(silence.mock.callCount(), 1);
	assert.deepEqual(sent, []);
});

test("HTTP stop alone cannot submit a partial if the final event stream times out", async t => {
	const { VoiceClient } = await import("../web/src/voice.js");
	const { voice, clients, state, sent } = fixture(t);
	const [session] = clients;
	session.onPartial("还没说完");
	voice.finish();
	const client = new VoiceClient({ onClosed: session.onClosed });
	const request = Promise.withResolvers();
	client.remote = async () => request.resolve();
	const pending = client.stop();
	await request.promise;
	t.mock.timers.tick(6001);
	await pending;
	assert.equal(state.phase, "editing");
	assert.equal(state.caption, "还没说完");
	assert.deepEqual(sent, []);
});

test("a late final after HTTP stop wins over the earlier partial", async t => {
	const { VoiceClient } = await import("../web/src/voice.js");
	const { voice, clients, sent } = fixture(t);
	const [session] = clients;
	session.onPartial("旧版本");
	voice.finish();
	const client = new VoiceClient({ onFinal: session.onFinal, onClosed: session.onClosed });
	const request = Promise.withResolvers();
	client.remote = async () => request.resolve();
	const pending = client.stop();
	await request.promise;
	t.mock.timers.tick(1200);
	client.dispatch({ type: "final", text: "最终版本" });
	client.dispatch({ type: "done" });
	await pending;
	assert.deepEqual(sent, ["最终版本"]);
});

test("manual interruption listens during work and settling cannot replace active recognition", async t => {
	const { voice, state, clients, sent, silence, settle } = fixture(t, true);
	assert.equal(clients.length, 0);
	voice.interrupt();
	assert.equal(silence.mock.callCount(), 1);
	clients[0].onPartial("补充说明");
	settle();
	assert.equal(clients.length, 1);
	await clients[0].onClosed();
	assert.deepEqual(sent, ["补充说明"]);
	settle();
	assert.equal(state.phase, "listening");
	assert.equal(clients.length, 2);
	voice.hangup();
});

test("monitor bounds pre-roll and forwards the beginning of speech and connection gap in order", async () => {
	let mic;
	let triggers = 0;
	const capture = await monitorSpeech(24000, () => triggers++, async options => {
		mic = options;
		return { stop() {} };
	});
	assert.equal(mic.sampleRate, 24000);
	for (let i = 0; i < 13; i++) {
		const pcm = i >= 10 ? vowel(24000) : new Int16Array(4800);
		pcm[0] = i;
		mic.onChunk(new Uint8Array(pcm.buffer));
		mic.onLevel(i >= 8 ? 0.1 : 0);
	}
	assert.equal(triggers, 1);
	capture.begin();
	const received = [];
	capture.connect({ onChunk: value => received.push(value[0]) });
	mic.onChunk(new Uint8Array([13, 0]));
	assert.deepEqual(received, [6, 7, 8, 9, 10, 11, 12, 13]);
});

test("normal listening drops the previous answer's quiet buffer", async () => {
	let mic;
	const capture = await monitorSpeech(16000, () => assert.fail(), async options => {
		mic = options;
		return { stop() {} };
	});
	mic.onChunk(new Uint8Array(6400));
	mic.onLevel(0.001);
	capture.begin();
	mic.onChunk("opening");
	const received = [];
	capture.connect({ onChunk: value => received.push(value) });
	assert.deepEqual(received, ["opening"]);
});

test("recognition errors close the call and release the microphone", t => {
	const { state, clients, errors } = fixture(t);
	clients[0].onError("offline");
	assert.equal(state.active, false);
	assert.equal(clients[0].cancel.mock.callCount(), 1);
	assert.deepEqual(errors, ["offline"]);
});

test("a failed microphone setup stops all tracks and closes its audio context", async t => {
	const { startCapture } = await import("../web/src/voice.js");
	const stop = t.mock.fn();
	const close = t.mock.fn(async () => {});
	const oldWindow = globalThis.window;
	const oldMedia = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
	t.after(() => {
		if (oldMedia) Object.defineProperty(navigator, "mediaDevices", oldMedia);
		else delete navigator.mediaDevices;
		if (oldWindow === undefined) delete globalThis.window;
		else globalThis.window = oldWindow;
	});
	Object.defineProperty(navigator, "mediaDevices", {
		value: { getUserMedia: async () => ({ getTracks: () => [{ stop }, { stop }] }) },
		configurable: true,
	});
	globalThis.window = { AudioContext: class {
		close = close;
		createMediaStreamSource() { throw new Error("source unavailable"); }
	} };
	await assert.rejects(startCapture({ sampleRate: 16000 }), /source unavailable/);
	assert.equal(stop.mock.callCount(), 2);
	assert.equal(close.mock.callCount(), 1);
});

test("a failed ASR negotiation releases buffered audio", async t => {
	const { VoiceClient } = await import("../web/src/voice.js");
	const stop = t.mock.fn();
	t.mock.method(globalThis, "fetch", async () => new Response("offline", { status: 503 }));
	const client = new VoiceClient();
	await assert.rejects(client.start({ stop }), /offline/);
	assert.equal(stop.mock.callCount(), 1);
	assert.equal(client.state, "idle");
});

test("stopping during ASR startup cancels a late session without submitting speech", async t => {
	const { VoiceClient } = await import("../web/src/voice.js");
	const start = Promise.withResolvers();
	const calls = [];
	t.mock.method(globalThis, "fetch", async url => {
		calls.push(url.split("?")[0].split("/").pop());
		return calls.length === 1 ? start.promise : new Response("ok");
	});
	const results = [];
	const client = new VoiceClient({ onClosed: result => results.push(result) });
	const opening = client.start({ stop() {}, connect() { assert.fail("cancelled capture connected"); } });
	await client.stop();
	start.resolve(Response.json({ id: "late" }));
	await opening;
	assert.deepEqual(calls, ["start", "cancel"]);
	assert.deepEqual(results, [{ confirmed: false }]);
	assert.equal(client.state, "idle");
});

test("VoiceClient hands buffered 16 kHz speech to a 24 kHz bridge and waits for final text", async t => {
	const { VoiceClient } = await import("../web/src/voice.js");
	const requests = [];
	const audio = [];
	const captions = [];
	let mic;
	let events;
	const original = globalThis.EventSource;
	t.after(() => { globalThis.EventSource = original; });
	globalThis.EventSource = class {
		constructor() { events = this; }
		close() {}
	};
	t.mock.method(globalThis, "fetch", async (url, options) => {
		const action = url.split("?")[0].split("/").pop();
		requests.push(action);
		if (action === "start") return Response.json({ id: "sample", sampleRate: 24000 });
		if (action === "audio") audio.push(...new Int16Array(options.body.buffer));
		if (action === "stop") {
			events.onmessage({ data: JSON.stringify({ type: "final", text: "继续" }) });
			events.onmessage({ data: JSON.stringify({ type: "done" }) });
		}
		return new Response("ok");
	});
	const capture = await monitorSpeech(16000, () => {}, async handlers => {
		mic = handlers;
		return { stop() {} };
	});
	capture.begin();
	mic.onChunk(new Uint8Array(new Int16Array(3200).fill(1000).buffer));
	const client = new VoiceClient({
		onFinal: text => captions.push(text),
		onClosed: () => captions.push("closed"),
	});
	await client.start(capture);
	mic.onChunk(new Uint8Array(new Int16Array(3200).fill(-1000).buffer));
	await client.stop();
	assert.deepEqual(requests, ["start", "audio", "audio", "stop"]);
	assert.ok(Math.abs(audio.length - 9600) <= 2);
	assert.equal(audio[0], 1000);
	assert.equal(audio.at(-1), -1000);
	assert.deepEqual(captions, ["继续", "closed"]);
});

test("a louder non-voice source cannot request an interruption", () => {
	let seed = 123;
	for (const pcm of [
		new Int16Array(3200).fill(19000),
		Int16Array.from({ length: 3200 }, (_, i) => i === 500 ? 31000 : 0),
		Int16Array.from({ length: 3200 }, (_, i) => 20000 * Math.sin(2 * Math.PI * 200 * i / 16000)),
		Int16Array.from({ length: 3200 }, () => {
			seed = (1664525 * seed + 1013904223) >>> 0;
			return seed / 65536 - 32768;
		}),
	]) assert.equal(speechCandidate(new Uint8Array(pcm.buffer), 16000), false);
});

test("damped, delayed TTS with inverted polarity is rejected at both bridge rates", () => {
	for (const rate of [16000, 24000]) {
		const source = vowel(rate);
		const bytes = new Uint8Array(Int16Array.from(source, x => -0.35 * x).buffer);
		const samples = new Float32Array(32768);
		samples.set(Float32Array.from(vowel(48000), x => x / 32768), 11880);
		assert.equal(speechCandidate(bytes, rate), true);
		assert.equal(speechCandidate(bytes, rate, () => ({ samples, rate: 48000 })), false);
	}
});

test("playback text covers fragments, sentence boundaries, misheard syllables and short tails", t => {
	t.mock.timers.enable({ apis: ["Date"] });
	const echo = createEchoGuard();
	echo.playing("我刚刚检查完了项目。");
	assert.equal(echo.filter("检查完了"), "");
	assert.equal(echo.filter("我刚刚检察完了项目！"), "");
	assert.equal(echo.filter("我刚刚检查完了项目，停！"), "停！");
	echo.playing("接着说说测试结果");
	assert.equal(echo.filter("项目，接着说说"), "");
	assert.equal(echo.filter("接着说说测试结果，等一下，还有个问题"), "等一下，还有个问题");
	assert.equal(echo.filter("喂，等一下！"), "喂，等一下！");
	echo.end();
	assert.equal(echo.filter("测试结果"), "");
	t.mock.timers.tick(2300);
	assert.equal(echo.filter("测试结果"), "测试结果");
	assert.equal(isInterruption("嗯", true), false);
	assert.equal(isInterruption("停", true), true);
});

async function probeFixture(t) {
	let mic;
	const echo = createEchoGuard();
	echo.playing("今天过得怎么样？");
	const result = fixture(t, true, {
		canInterrupt: () => true,
		echoGuard: echo,
		captureMic: async handlers => {
			mic = handlers;
			return { stop() {} };
		},
	});
	await Promise.resolve();
	await Promise.resolve();
	mic.onChunk(new Uint8Array(vowel().buffer));
	assert.equal(result.clients.length, 1);
	return { ...result, echo };
}

test("a slow final after playback ends cannot turn the last sentence into a new prompt", async t => {
	const { clients, echo, settle, sent, silence, state } = await probeFixture(t);
	echo.end();
	settle();
	t.mock.timers.tick(4800);
	clients[0].onFinal("今天过得怎么样");
	assert.equal(state.caption, "");
	await clients[0].onClosed();
	assert.deepEqual(sent, []);
	assert.equal(silence.mock.callCount(), 0);
});

test("manual takeover during a probe flush ignores its late transcript", async t => {
	const { clients, voice, sent, silence, state } = await probeFixture(t);
	t.mock.timers.tick(4000);
	assert.equal(clients[0].state, "stopping");
	voice.interrupt();
	clients[0].onFinal("已经过期");
	await clients[0].onClosed();
	assert.equal(state.phase, "listening");
	assert.equal(silence.mock.callCount(), 1);
	clients[1].onFinal("我接着说");
	await clients[1].onClosed();
	assert.deepEqual(sent, ["我接着说"]);
});

test("an unconfirmed acoustic candidate cannot silence or submit the answer", async t => {
	const { state, clients, silence, sent } = await probeFixture(t);
	const [asr] = clients;
	asr.onPartial("今天过得");
	asr.onPartial("今天郭");
	asr.onFinal("今天过的怎么样");
	asr.onPartial("[noise]");
	asr.onFinal("嗯");
	assert.equal(state.phase, "monitor");
	await asr.onClosed();
	assert.deepEqual(sent, []);
	assert.equal(silence.mock.callCount(), 0);
});

test("independent words interrupt once and can be sent immediately", async t => {
	const { voice, state, clients, silence, sent } = await probeFixture(t);
	const [asr] = clients;
	asr.onPartial("等一下");
	asr.onFinal("等一下");
	assert.equal(state.phase, "listening");
	assert.equal(silence.mock.callCount(), 1);
	assert.equal(state.caption, "等一下");
	voice.finish();
	assert.equal(state.phase, "stopping");
	await asr.onClosed();
	assert.deepEqual(sent, ["等一下"]);
});

test("a failed speech check leaves playback untouched and manual takeover available", async t => {
	const { voice, clients, silence, state } = await probeFixture(t);
	clients[0].onError("timeout");
	assert.equal(silence.mock.callCount(), 0);
	assert.equal(state.unavailable, true);
	voice.interrupt();
	assert.equal(silence.mock.callCount(), 1);
	assert.equal(state.phase, "listening");
});
