import test from "node:test";
import assert from "node:assert/strict";
import { synthesizeTts } from "../extensions/voice/tts.ts";

const BASE = {
	url: "http://omni-stream.invalid", apiKey: "", model: "fishaudio/drama-3", voice: "default",
	format: "wav", speed: 1, stream: true, xVectorOnlyMode: true, referenceAudio: "", referenceText: "",
};

/** Build the SSE body Drama-3 / vLLM-Omni actually sends: delta events then a done event. */
function sseBody(deltas, { sampleRate = 44100, channels = 1, done = true } = {}) {
	const events = deltas.map((buf) =>
		`event: speech.audio.delta\ndata: ${JSON.stringify({ type: "speech.audio.delta", audio: buf.toString("base64"), response_format: "pcm", sample_rate: sampleRate, channels })}\n\n`,
	);
	if (done) events.push(`event: speech.audio.done\ndata: ${JSON.stringify({ type: "speech.audio.done", duration: 0.5, truncated: false })}\n\n`);
	return events.join("");
}

/** A fetch mock that answers with an SSE stream, split across chunks to exercise the buffer. */
function mockSse(sse, { contentType = "text/event-stream; charset=utf-8" } = {}) {
	const requests = [];
	globalThis.fetch = async (url, init) => {
		requests.push(init);
		const bytes = new TextEncoder().encode(sse);
		const mid = Math.floor(bytes.length / 2);
		const stream = new ReadableStream({
			start(controller) {
				controller.enqueue(bytes.subarray(0, mid));
				controller.enqueue(bytes.subarray(mid));
				controller.close();
			},
		});
		return { ok: true, headers: { get: () => contentType }, body: stream };
	};
	return requests;
}

test("streaming asks for pcm deltas and assembles them into a WAV clip", async t => {
	const previousFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = previousFetch; });
	// known int16 PCM, split across two deltas like a live stream
	const pcm = Buffer.alloc(64);
	for (let i = 0; i < 32; i++) pcm.writeInt16LE(i * 100 - 1600, i * 2);
	const requests = mockSse(sseBody([pcm.subarray(0, 32), pcm.subarray(32)]));

	const result = await synthesizeTts(BASE, "你好");
	const payload = JSON.parse(requests.at(-1).body);
	assert.equal(payload.stream, true, "the request opts into streaming");
	assert.equal(payload.response_format, "pcm", "streaming rides raw pcm");
	assert.equal(result.contentType, "audio/wav");

	const audio = result.audio;
	assert.equal(audio.subarray(0, 4).toString(), "RIFF");
	assert.equal(audio.subarray(8, 12).toString(), "WAVE");
	assert.equal(audio.length, 44 + pcm.length, "a 44-byte header wraps the whole clip");
	assert.equal(audio.readUInt32LE(24), 44100, "sample rate comes from the deltas");
	assert.equal(audio.readUInt16LE(22), 1, "channels come from the deltas");
	assert.equal(audio.readUInt16LE(34), 16, "16-bit pcm");
	assert.equal(audio.readUInt32LE(40), pcm.length, "data chunk size");
	assert.ok(audio.subarray(44).equals(pcm), "the data chunk is exactly the streamed pcm");
});

test("streaming honours a non-default sample rate and channel count", async t => {
	const previousFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = previousFetch; });
	const pcm = Buffer.alloc(8, 0x01);
	mockSse(sseBody([pcm], { sampleRate: 24000, channels: 2 }));
	const result = await synthesizeTts(BASE, "x");
	assert.equal(result.audio.readUInt32LE(24), 24000);
	assert.equal(result.audio.readUInt16LE(22), 2);
	assert.equal(result.audio.readUInt32LE(28), 24000 * 2 * 2, "byte rate = rate * channels * 2");
});

test("a streaming error event surfaces as a failure", async t => {
	const previousFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = previousFetch; });
	const sse = `event: speech.error\ndata: ${JSON.stringify({ type: "speech.error", error: { message: "voice not found" } })}\n\n`;
	mockSse(sse);
	await assert.rejects(() => synthesizeTts(BASE, "你好"), /voice not found/);
});

test("a stream that ends without any audio is an error, not an empty clip", async t => {
	const previousFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = previousFetch; });
	mockSse(`event: speech.audio.done\ndata: ${JSON.stringify({ type: "speech.audio.done", duration: 0 })}\n\n`);
	await assert.rejects(() => synthesizeTts(BASE, "你好"), /no audio/);
});

test("streaming still carries the cloning reference in the payload", async t => {
	const previousFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = previousFetch; });
	const pcm = Buffer.alloc(4, 0x02);
	const requests = mockSse(sseBody([pcm]));
	await synthesizeTts({ ...BASE, maxNewTokens: 1200, referenceMode: "url", referenceAudio: "http://127.0.0.1:9077/ref.wav", referenceText: "参考文本" }, "你好");
	const payload = JSON.parse(requests.at(-1).body);
	assert.equal(payload.stream, true);
	assert.equal(payload.max_new_tokens, 1200);
	assert.equal(payload.ref_audio, "http://127.0.0.1:9077/ref.wav");
	assert.equal(payload.ref_text, "参考文本");
});