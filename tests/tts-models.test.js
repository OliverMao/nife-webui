import test from "node:test";
import assert from "node:assert/strict";
import { modelsUrl, listTtsModels } from "../extensions/voice/tts.ts";

test("modelsUrl derives the model-list endpoint from any base shape", () => {
	assert.equal(modelsUrl("https://llmx.yoobit.cn/tts/v1"), "https://llmx.yoobit.cn/tts/v1/models");
	assert.equal(modelsUrl("https://llmx.yoobit.cn/tts/v1/audio/speech"), "https://llmx.yoobit.cn/tts/v1/models");
	assert.equal(modelsUrl("http://host:8081"), "http://host:8081/v1/models");
	assert.equal(modelsUrl("http://host:8081/v1"), "http://host:8081/v1/models");
	assert.equal(modelsUrl("https://x/v1/"), "https://x/v1/models", "a trailing slash is folded");
	assert.throws(() => modelsUrl("ftp://x/v1"), /http/);
});

test("listTtsModels parses the OpenAI list, tolerates bare entries, dedupes, and sends the key", async (t) => {
	const previousFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = previousFetch; });
	let seenUrl = "";
	let seenAuth = "";
	globalThis.fetch = async (url, init) => {
		seenUrl = String(url);
		seenAuth = init.headers.Authorization;
		return {
			ok: true,
			json: async () => ({ data: [{ id: "fishaudio/drama-3" }, { id: "fishaudio/drama-3" }, { id: "other/model" }, { nope: 1 }, "bare/id"] }),
		};
	};
	const models = await listTtsModels({ url: "http://omni.invalid/v1", apiKey: "k" });
	assert.equal(seenUrl, "http://omni.invalid/v1/models");
	assert.equal(seenAuth, "Bearer k");
	assert.deepEqual(models, ["fishaudio/drama-3", "other/model", "bare/id"]);
});

test("listTtsModels throws on a transport/HTTP failure and on a missing endpoint", async (t) => {
	const previousFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = previousFetch; });
	globalThis.fetch = async () => ({ ok: false, status: 404 });
	await assert.rejects(() => listTtsModels({ url: "http://omni.invalid/v1", apiKey: "" }), /404/);
	await assert.rejects(() => listTtsModels({ url: "", apiKey: "" }), /not configured/);
});