// The S3 file store at the real bridge: always-on config API, route gating, and the two /api/upload
// paths (legacy cache dir fallback vs the store). Run with:
//   node --experimental-transform-types --test tests/webui-s3.test.js

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { registerHooks, createRequire } from "node:module";
import { mkdtemp, rm, writeFile, readFile, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Same harness as webui-private.test.js: typebox resolves from inside nife's install, the child
// process calls never reach the real world, and every path the bridge derives moves to scratch.
let nifeEntryUrl;
let typeboxUrl;
try {
	nifeEntryUrl = process.env.NIFE_WEBUI_TEST_ENTRY
		? pathToFileURL(process.env.NIFE_WEBUI_TEST_ENTRY).href
		: import.meta.resolve("nife-coding-agent");
	typeboxUrl = pathToFileURL(createRequire(fileURLToPath(nifeEntryUrl)).resolve("typebox")).href;
} catch {
	nifeEntryUrl = undefined;
}

const scratch = await mkdtemp(join(tmpdir(), "nife-webui-s3-"));
after(async () => {
	const bridge = globalThis.__nifeWebui;
	try {
		clearInterval(bridge?.sweep);
		bridge?.server.close();
		bridge?.server.closeAllConnections();
	} catch {
		// already down
	}
	delete globalThis.__nifeWebui;
	await rm(scratch, { recursive: true, force: true });
});

const shimPath = join(scratch, "child-process-shim.mjs");
await writeFile(
	shimPath,
	`export * from "node:child_process";
const finish = (args) => {
	const callback = args.find((value) => typeof value === "function");
	if (callback) queueMicrotask(() => callback(Object.assign(new Error("shimmed in test"), { code: "ENOENT" })));
	return { unref() {} };
};
export const execFile = finish;
export const spawn = () => ({ on() {}, once() {}, unref() {}, kill() {} });
export const spawnSync = () => ({ status: 1, stdout: "", stderr: "shimmed in test", pid: 0, output: [], signal: null });
`,
);

const nifeShimPath = join(scratch, "nife-shim.mjs");
if (nifeEntryUrl) {
	await writeFile(
		nifeShimPath,
		`export * from ${JSON.stringify(nifeEntryUrl)};
export const buildSessionProjection = () => ({ messages: [] });
export const createCodemodeExtension = () => ({ name: "codemode", factory: () => {}, replaceable: true, builtin: true });
`,
	);
}
const nifeShimUrl = process.env.NIFE_WEBUI_TEST_ENTRY ? nifeEntryUrl : nifeEntryUrl ? pathToFileURL(nifeShimPath).href : undefined;

const shimUrl = pathToFileURL(shimPath).href;
registerHooks({
	resolve(specifier, context, nextResolve) {
		// the shims re-export the real modules: let those through or they would import themselves
		// Exercise the real Windows ACL writer on the scratch ModelHub config only.
		if (specifier === "node:child_process" && context.parentURL !== shimUrl &&
			!context.parentURL?.endsWith("/config/windows-private-file.ts")) return { url: shimUrl, shortCircuit: true };
		if (specifier === "nife-coding-agent" && nifeShimUrl && context.parentURL !== nifeShimUrl) {
			return { url: nifeShimUrl, shortCircuit: true };
		}
		if (specifier === "typebox" && typeboxUrl) return { url: typeboxUrl, shortCircuit: true };
		return nextResolve(specifier, context);
	},
});

// Everything the bridge derives from the agent dir (webui data, project sessions, prefs, upload
// root) moves under the scratch directory with this.
process.env.NIFE_CODING_AGENT_DIR = join(scratch, "agent");
delete process.env.NIFE_WEBUI;

const { default: webui } = await import("../extensions/webui.ts");
const projectDir = join(scratch, "project");
let handlers;
let ctx;
const sentMessages = [];
const modelRegistryRefreshes = [];
before(async () => {
	({ handlers, ctx } = mockBridge());
	await handlers.get("session_start")({ reason: "startup" }, ctx);
});

function mockBridge() {
	const handlers = new Map();
	const api = {
		on(name, handler) {
			handlers.set(name, handler);
		},
		registerCommand(name, definition) { handlers.set(name, definition.handler); },
		getActiveTools: () => [],
		getAllTools: () => [],
		setActiveTools() {},
		getSessionName: () => undefined,
		setSessionName() {},
		sendUserMessage(message) { sentMessages.push(message); },
	};
	const sessionManager = {
		getSessionFile: () => undefined,
		getSessionDir: () => join(scratch, "agent", "sessions"),
		getEntries: () => [],
		getBranch: () => [],
		getSessionId: () => "host-under-test",
		getCwd: () => projectDir,
		getSessionName: () => undefined,
	};
	const ctx = {
		sessionManager,
		cwd: projectDir,
		mode: "tui",
		isIdle: () => true,
		ui: { notify() {}, confirm: async () => true, select: async () => "", input: async () => "", editor: async () => "" },
		modelRegistry: {
			getAvailable: () => [],
			find: () => undefined,
			getError: () => undefined,
			refresh: async (options) => {
				modelRegistryRefreshes.push(options);
				return { errors: new Map() };
			},
		},
		scopedModels: [],
		model: undefined,
		thinkingLevel: "off",
		getContextUsage: () => null,
		compact() {},
	};
	webui(api);
	return { handlers, ctx };
}

function bridgeBase() {
	const bridge = globalThis.__nifeWebui;
	assert.ok(bridge, "the bridge did not start");
	return { bridge, base: `http://127.0.0.1:${bridge.port}` };
}

async function s3ConfigGet(base, token) {
	const response = await fetch(`${base}/api/s3/config?t=${token}`);
	assert.equal(response.status, 200);
	return response.json();
}

async function s3ConfigPost(base, token, body) {
	return fetch(`${base}/api/s3/config?t=${token}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

async function uploadFile(base, token, name, bytes) {
	return fetch(`${base}/api/upload?t=${token}`, {
		method: "POST",
		headers: { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(name) },
		body: bytes,
	});
}

test("S3 store is always on at startup: routes answer, keys are minted, uploads use the store", async () => {
	const { bridge, base } = bridgeBase();
	const config = await s3ConfigGet(base, bridge.token);
	assert.equal(config.enabled, true);
	assert.ok(config.accessKey.startsWith("NIFE"));
	assert.equal(config.hasSecret, true);
	assert.equal(config.ttlDays, 7);
	assert.equal(config.maxMb, 256);
	assert.equal((await fetch(`${base}/novelists?t=${bridge.token}`, { method: "PUT" })).status, 200);
	// drops land in the store and answer with a model-fetchable url
	const uploaded = await uploadFile(base, bridge.token, "note.txt", Buffer.from("legacy drop"));
	assert.equal(uploaded.status, 200);
	const answer = await uploaded.json();
	assert.ok(answer.path.startsWith(join(scratch, "webui", "s3", "uploads")), answer.path);
	assert.ok(answer.url.startsWith(`${base}/uploads/`), answer.url);
	assert.equal(answer.name, "note.txt");
	assert.equal(await (await fetch(answer.url)).text(), "legacy drop");
});

test("the settings API persists keys and ignores the legacy enable flag", async () => {
	const { bridge, base } = bridgeBase();
	const saved = await s3ConfigPost(base, bridge.token, { enabled: true });
	assert.equal(saved.status, 200);
	const config = await saved.json();
	assert.equal(config.enabled, true);
	assert.ok(config.accessKey.startsWith("NIFE"));
	assert.equal(config.hasSecret, true);
	// the record rides in webui.json next to the other prefs
	const prefs = JSON.parse(await readFile(join(scratch, "agent", "webui.json"), "utf8"));
	assert.equal(prefs.s3.enabled, true);
	assert.ok(prefs.s3.accessKey);
	assert.ok(prefs.s3.secretKey);
	// token-authenticated write, public read (uploads already holds the earlier note, so prune keeps it)
	const put = await fetch(`${base}/uploads/ref.wav?t=${bridge.token}`, { method: "PUT", body: "RIFF-data" });
	assert.equal(put.status, 200);
	const answer = await put.json();
	assert.equal(answer.url, `${base}/uploads/ref.wav`);
	const got = await fetch(`${base}/uploads/ref.wav`);
	assert.equal(got.status, 200);
	assert.equal(await got.text(), "RIFF-data");
	// drops ride the store and come back with a model-fetchable url
	const uploaded = await uploadFile(base, bridge.token, "voice.wav", Buffer.from("RIFF-drop"));
	assert.equal(uploaded.status, 200);
	const uploadAnswer = await uploaded.json();
	assert.ok(uploadAnswer.path.startsWith(join(scratch, "webui", "s3", "uploads")), uploadAnswer.path);
	assert.ok(uploadAnswer.url.startsWith(`${base}/uploads/`), uploadAnswer.url);
	const fetched = await fetch(uploadAnswer.url);
	assert.equal(fetched.status, 200);
	assert.equal(await fetched.text(), "RIFF-drop");
	// bad payloads are refused with 400 and leave the stored config alone
	assert.equal((await s3ConfigPost(base, bridge.token, { ttlDays: -1 })).status, 400);
	assert.equal((await s3ConfigPost(base, bridge.token, { maxMb: 0 })).status, 400);
	// an old page posting enabled:"yes" or enabled:false cannot turn it off or fail the save
	const legacy = await s3ConfigPost(base, bridge.token, { enabled: false });
	assert.equal(legacy.status, 200);
	assert.equal((await legacy.json()).enabled, true);
	const after = await s3ConfigGet(base, bridge.token);
	assert.equal(after.enabled, true);
	assert.equal(after.ttlDays, 7);
});

test("the legacy enabled:false switch cannot turn the store off", async () => {
	const { bridge, base } = bridgeBase();
	const saved = await s3ConfigPost(base, bridge.token, { enabled: false });
	assert.equal(saved.status, 200);
	assert.equal((await saved.json()).enabled, true);
	const uploaded = await uploadFile(base, bridge.token, "again.txt", Buffer.from("legacy again"));
	assert.equal(uploaded.status, 200);
	const answer = await uploaded.json();
	assert.ok(answer.path.startsWith(join(scratch, "webui", "s3", "uploads")), answer.path);
	assert.ok(answer.url.startsWith(`${base}/uploads/`), answer.url);
	const prefs = JSON.parse(await readFile(join(scratch, "agent", "webui.json"), "utf8"));
	assert.equal(prefs.s3.enabled, true);
});

test("a configured upstream S3 receives the signed PUT and its public URL wins", async () => {
	const { bridge, base } = bridgeBase();
	// a tiny mock S3 on loopback: accepts whatever arrives and remembers it
	const received = [];
	const mock = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			received.push({ method: req.method, url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
			res.writeHead(req.method === "PUT" ? 200 : 204);
			res.end();
		});
	});
	await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
	const mockBase = `http://127.0.0.1:${mock.address().port}`;
	try {
		// enable the store and point the upstream at the mock
		const saved = await s3ConfigPost(base, bridge.token, {
			enabled: true,
			upstream: { endpoint: mockBase, bucket: "nife", region: "us-east-1", accessKey: "UPKEY", secretKey: "UPSECRET" },
		});
		assert.equal(saved.status, 200);
		const config = await saved.json();
		assert.equal(config.upstream.active, true);
		assert.equal(config.upstream.publicBase, `${mockBase}/nife`);
		assert.equal(config.upstream.hasSecret, true);

		// a drop now rides to the mock with a signature, and the response url is the public one
		const uploaded = await uploadFile(base, bridge.token, "voice.wav", Buffer.from("RIFF-drop"));
		assert.equal(uploaded.status, 200);
		const answer = await uploaded.json();
		assert.match(answer.url, /^http:\/\/127\.0\.0\.1:\d+\/nife\/[a-f0-9]{16}\.wav$/, answer.url);
		assert.equal(received.length, 1);
		assert.equal(received[0].method, "PUT");
		assert.equal(received[0].url, new URL(answer.url).pathname);
		assert.equal(received[0].body.toString(), "RIFF-drop");
		assert.match(String(received[0].headers.authorization ?? ""), /^AWS4-HMAC-SHA256 Credential=UPKEY\//);
		assert.equal(received[0].headers["content-type"], "audio/wav");
		// the local copy still exists for the agent's path
		assert.equal(await readFile(answer.path, "utf8"), "RIFF-drop");

		// clearing the upstream keeps the store but stops the remote pushes
		assert.equal((await s3ConfigPost(base, bridge.token, { upstream: null })).status, 200);
		const plain = await uploadFile(base, bridge.token, "plain.wav", Buffer.from("x"));
		const plainAnswer = await plain.json();
		assert.ok(plainAnswer.url.startsWith(`${base}/uploads/`), plainAnswer.url);
		assert.equal(received.length, 1, "no second upstream push");
	} finally {
		mock.closeAllConnections?.();
		await new Promise((resolve) => mock.close(resolve));
	}
});

test("TTS composes the model request itself: a local reference rides to the upstream and back as a URL", async () => {
	const { bridge, base } = bridgeBase();
	const refFile = join(scratch, "tts-ref-src", "voice.wav");
	await mkdir(join(scratch, "tts-ref-src"), { recursive: true });
	await writeFile(refFile, "RIFF-first-version");

	// mock S3 (captures the signed PUTs) and mock TTS server (captures the composed payloads)
	const s3Hits = [];
	const mockS3 = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			s3Hits.push({ method: req.method, url: req.url ?? "", body: Buffer.concat(chunks) });
			res.writeHead(req.method === "PUT" ? 200 : 204);
			res.end();
		});
	});
	await new Promise((resolve) => mockS3.listen(0, "127.0.0.1", resolve));
	const mockS3Base = `http://127.0.0.1:${mockS3.address().port}`;
	const ttsHits = [];
	const mockTts = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			ttsHits.push(Buffer.concat(chunks).toString("utf8"));
			res.writeHead(200, { "content-type": "audio/wav" });
			res.end(Buffer.from("FAKE-WAV"));
		});
	});
	await new Promise((resolve) => mockTts.listen(0, "127.0.0.1", resolve));
	const mockTtsBase = `http://127.0.0.1:${mockTts.address().port}`;

	const synthesize = async () => {
		const response = await fetch(`${base}/api/tts?t=${bridge.token}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "hello" }),
		});
		assert.equal(response.status, 200, await response.clone().text());
		return JSON.parse(ttsHits.at(-1));
	};

	try {
		// upstream → mock S3; the TTS endpoint → mock TTS server; the reference is a plain local file.
		// Voice delivery is URL-based whenever an upstream exists — no switch needed.
		assert.equal((await s3ConfigPost(base, bridge.token, {
			enabled: true,
			upstream: { endpoint: mockS3Base, bucket: "nife", region: "us-east-1", accessKey: "UPKEY", secretKey: "UPSECRET" },
		})).status, 200);
		const configured = await fetch(`${base}/api/tts/config?t=${bridge.token}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				url: mockTtsBase, model: "", voice: "default", format: "wav",
				referenceAudio: refFile, referenceText: "the reference transcript", referenceMode: "auto",
			}),
		});
		assert.equal(configured.status, 200);

		// first synthesis: the reference rides to the mock S3 and the TTS request carries the public URL
		let payload = await synthesize();
		assert.equal(s3Hits.length, 1);
		// the PUT itself carries no query (the signature covers none); the ?v= tag lives on the
		// public URL handed back, which is what defeats a stale edge cache after an edit
		assert.match(s3Hits[0].url, /^\/nife\/tts-ref\/nife-voice-[0-9a-f]{8}\.wav$/);
		assert.equal(s3Hits[0].body.toString(), "RIFF-first-version");
		const firstUrl = payload.ref_audio;
		assert.match(firstUrl, new RegExp(`^${mockS3Base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/nife/tts-ref/nife-voice-[0-9a-f]{8}\\.wav\\?v=[0-9a-f]{8}$`));
		assert.equal(payload.ref_text, "the reference transcript");
		assert.equal(payload.voice, "default");

		// unchanged file: the fingerprint cache skips the re-upload and reuses the URL
		payload = await synthesize();
		assert.equal(s3Hits.length, 1, "the fingerprint cache skips the re-upload");
		assert.equal(payload.ref_audio, firstUrl);

		// in-place edit: re-upload and a fresh ?v= tag (the CDN staleness guard)
		await writeFile(refFile, "RIFF-second-version-longer");
		payload = await synthesize();
		assert.equal(s3Hits.length, 2);
		assert.equal(s3Hits[1].body.toString(), "RIFF-second-version-longer");
		assert.notEqual(payload.ref_audio, firstUrl);
		assert.match(payload.ref_audio, /\?v=[0-9a-f]{8}$/);
	} finally {
		for (const mock of [mockS3, mockTts]) {
			mock.closeAllConnections?.();
			await new Promise((resolve) => mock.close(resolve));
		}
		await s3ConfigPost(base, bridge.token, { upstream: null, modelUrls: false });
	}
});

test("the TTS settings form round-trips and the preview endpoint synthesizes audio", async () => {
	const { bridge, base } = bridgeBase();
	// a mock TTS server stands in for the configured endpoint; it captures what the bridge sends
	const ttsHits = [];
	const mockTts = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			ttsHits.push(Buffer.concat(chunks).toString("utf8"));
			res.writeHead(200, { "content-type": "audio/wav" });
			res.end(Buffer.from("FAKE-WAV-FOR-PREVIEW"));
		});
	});
	await new Promise((resolve) => mockTts.listen(0, "127.0.0.1", resolve));
	const mockTtsBase = `http://127.0.0.1:${mockTts.address().port}`;
	try {
		// the exact payload the 文字转语音 settings form saves
		const saved = await fetch(`${base}/api/tts/config?t=${bridge.token}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				url: mockTtsBase, model: "fishaudio/drama-3", voice: "default",
				format: "wav", speed: 1.2, maxNewTokens: 1024, referenceMode: "auto",
				referenceAudio: "", referenceText: "",
			}),
		});
		assert.equal(saved.status, 200);
		// the GET round-trips every field the form reads on load
		const config = await (await fetch(`${base}/api/tts/config?t=${bridge.token}`)).json();
		assert.equal(config.model, "fishaudio/drama-3");
		assert.equal(config.voice, "default");
		assert.equal(config.format, "wav");
		assert.equal(config.speed, 1.2);
		assert.equal(config.maxNewTokens, 1024);
		assert.equal(config.referenceMode, "auto");
		assert.equal(config.effective.url, mockTtsBase);
		assert.equal(config.hasKey, false);
		// the preview synthesizes through /api/tts and returns playable audio
		const preview = await fetch(`${base}/api/tts?t=${bridge.token}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "试听播放" }),
		});
		assert.equal(preview.status, 200);
		assert.equal(preview.headers.get("content-type"), "audio/wav");
		assert.equal(await preview.text(), "FAKE-WAV-FOR-PREVIEW");
		const payload = JSON.parse(ttsHits.at(-1));
		assert.equal(payload.input, "试听播放");
		assert.equal(payload.response_format, "wav");
		assert.equal(payload.model, "fishaudio/drama-3");
		assert.equal(payload.max_new_tokens, 1024, "maxNewTokens maps to the request max_new_tokens");
		assert.equal(payload.voice, "default");
	} finally {
		mockTts.closeAllConnections?.();
		await new Promise((resolve) => mockTts.close(resolve));
	}
});

test("the TTS voice library endpoints manage voices and synthesis uses the default voice", async () => {
	const { bridge, base } = bridgeBase();
	const ttsHits = [];
	const mockTts = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			ttsHits.push(Buffer.concat(chunks).toString("utf8"));
			res.writeHead(200, { "content-type": "audio/wav" });
			res.end(Buffer.from("FAKE-VOICE-AUDIO"));
		});
	});
	await new Promise((resolve) => mockTts.listen(0, "127.0.0.1", resolve));
	const mockTtsBase = `http://127.0.0.1:${mockTts.address().port}`;
	const call = (method, path, body) => fetch(`${base}${path}${path.includes("?") ? "&" : "?"}t=${bridge.token}`, {
		method,
		headers: body === undefined ? {} : { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	try {
		// an empty library resolves to nothing
		let list = await (await call("GET", "/api/tts/voices")).json();
		assert.deepEqual(list.voices, []);
		assert.equal(list.resolvedId, "");

		// register a default voice by locator (JSON, no upload)
		list = await (await call("POST", "/api/tts/voices", {
			name: "默认音色", refAudio: "https://voice.example.test/ref.wav", refText: "the transcript", isDefault: true,
		})).json();
		assert.equal(list.voices.length, 1);
		assert.equal(list.defaultId, list.voices[0].id);
		assert.equal(list.resolvedId, list.voices[0].id, "the first voice is active");

		// point the TTS endpoint at the mock, leaving referenceAudio empty
		await call("POST", "/api/tts/config", {
			url: mockTtsBase, model: "", voice: "default", format: "wav",
			referenceAudio: "", referenceText: "", referenceMode: "auto",
		});
		// synthesis with no custom reference rides the default voice's locator (url mode)
		const preview = await fetch(`${base}/api/tts?t=${bridge.token}`, {
			method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hi" }),
		});
		assert.equal(preview.status, 200);
		const payload = JSON.parse(ttsHits.at(-1));
		assert.equal(payload.ref_audio, "https://voice.example.test/ref.wav");
		assert.equal(payload.ref_text, "the transcript");

		// a second voice does not steal active; selecting and clearing follow the default
		const second = await (await call("POST", "/api/tts/voices", { name: "第二", refAudio: "https://voice.example.test/2.wav", refText: "t2" })).json();
		const secondId = second.voices.find((voice) => voice.name === "第二").id;
		assert.equal(second.active, list.defaultId, "active stays on the first voice");
		await call("POST", "/api/tts/voices/select", { active: secondId });
		list = await (await call("GET", "/api/tts/voices")).json();
		assert.equal(list.resolvedId, secondId);
		await call("POST", "/api/tts/voices/select", { active: "" });
		list = await (await call("GET", "/api/tts/voices")).json();
		assert.equal(list.resolvedId, list.defaultId);

		// random voice: no library reference is resolved and the request omits voice + reference fields
		await call("POST", "/api/tts/voices/select", { random: true });
		list = await (await call("GET", "/api/tts/voices")).json();
		assert.equal(list.random, true);
		assert.equal(list.active, "");
		assert.equal(list.resolvedId, "");
		const randomPreview = await fetch(`${base}/api/tts?t=${bridge.token}`, {
			method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "random voice" }),
		});
		assert.equal(randomPreview.status, 200);
		const randomPayload = JSON.parse(ttsHits.at(-1));
		assert.equal(randomPayload.voice, undefined, "random voice omits voice");
		assert.equal(randomPayload.ref_audio, undefined, "random voice omits the reference audio");
		assert.equal(randomPayload.ref_text, undefined);
		// picking a voice again leaves random mode
		await call("POST", "/api/tts/voices/select", { active: list.defaultId });
		list = await (await call("GET", "/api/tts/voices")).json();
		assert.equal(list.random, false);
		assert.equal(list.resolvedId, list.defaultId);

		// removal
		list = await (await call("DELETE", `/api/tts/voices?id=${secondId}`)).json();
		assert.equal(list.voices.length, 1);
		assert.equal(list.resolvedId, list.defaultId);
	} finally {
		mockTts.closeAllConnections?.();
		await new Promise((resolve) => mockTts.close(resolve));
	}
});

test("adding a voice by upload pushes the audio to the S3 upstream and registers its public URL", async () => {
	const { bridge, base } = bridgeBase();
	const s3Hits = [];
	const mockS3 = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			s3Hits.push({ method: req.method, url: req.url ?? "", body: Buffer.concat(chunks) });
			res.writeHead(req.method === "PUT" ? 200 : 204);
			res.end();
		});
	});
	await new Promise((resolve) => mockS3.listen(0, "127.0.0.1", resolve));
	const mockS3Base = `http://127.0.0.1:${mockS3.address().port}`;
	try {
		// enable the store with the upstream pointed at the mock; voice URLs need no switch
		await s3ConfigPost(base, bridge.token, {
			enabled: true,
			upstream: { endpoint: mockS3Base, bucket: "nife", region: "us-east-1", accessKey: "UPKEY", secretKey: "UPSECRET" },
		});
		// upload a voice: raw audio bytes plus descriptive headers
		const refreshesBefore = modelRegistryRefreshes.length;
		const added = await fetch(`${base}/api/tts/voices?t=${bridge.token}`, {
			method: "POST",
			headers: {
				"content-type": "application/octet-stream",
				"x-file-name": encodeURIComponent("我的音色.wav"),
				"x-voice-name": encodeURIComponent("我的音色"),
				"x-ref-text": encodeURIComponent("参考转录"),
				"x-voice-default": "1",
			},
			body: Buffer.from("RIFF-voice-audio"),
		});
		assert.equal(added.status, 200);
		const list = await added.json();
		// earlier tests in this file share the library, so find the voice by name rather than
		// assuming it is the only one
		const mine = list.voices.find((voice) => voice.name === "我的音色");
		assert.ok(mine, "the uploaded voice is registered");
		assert.equal(mine.refText, "参考转录");
		assert.equal(list.defaultId, mine.id, "marked as default");
		// the audio was pushed to the upstream and the refAudio is its public URL
		assert.equal(s3Hits.length, 1);
		assert.equal(s3Hits[0].method, "PUT");
		assert.match(s3Hits[0].url, /^\/nife\/tts-voices\/voice-[0-9a-f]{12}\.wav$/);
		assert.equal(s3Hits[0].body.toString(), "RIFF-voice-audio");
		assert.equal(mine.refAudio, `${mockS3Base}${s3Hits[0].url}`);
		// the S3 URL and the ASR text are persisted to models.json and the config is refreshed
		const root = JSON.parse(await readFile(join(scratch, "agent", "models.json"), "utf8"));
		const stored = root.ttsVoices.voices.find((voice) => voice.id === mine.id);
		assert.ok(stored, "the voice was written to models.json");
		assert.equal(stored.refAudio, `${mockS3Base}${s3Hits[0].url}`);
		assert.equal(stored.refText, "参考转录");
		assert.equal(modelRegistryRefreshes.length, refreshesBefore + 1, "the model config is refreshed after the write");
	} finally {
		mockS3.closeAllConnections?.();
		await new Promise((resolve) => mockS3.close(resolve));
		await s3ConfigPost(base, bridge.token, { upstream: null, modelUrls: false });
	}
});

test("voice upload delivery stays URL-based with an upstream even when the modelUrls switch is off", async () => {
	const { bridge, base } = bridgeBase();
	const s3Hits = [];
	const mockS3 = createServer((req, res) => {
		req.on("data", () => {});
		req.on("end", () => {
			s3Hits.push({ method: req.method, url: req.url ?? "" });
			res.writeHead(200);
			res.end();
		});
	});
	await new Promise((resolve) => mockS3.listen(0, "127.0.0.1", resolve));
	const mockS3Base = `http://127.0.0.1:${mockS3.address().port}`;
	try {
		// upstream configured, switch off: TTS voice delivery is URL-based regardless — the
		// modelUrls switch only governs LLM image payloads and voice-input (ASR) audio
		assert.equal((await s3ConfigPost(base, bridge.token, {
			enabled: true,
			modelUrls: false,
			upstream: { endpoint: mockS3Base, bucket: "nife", region: "us-east-1", accessKey: "UPKEY", secretKey: "UPSECRET" },
		})).status, 200);
		const added = await fetch(`${base}/api/tts/voices?t=${bridge.token}`, {
			method: "POST",
			headers: {
				"content-type": "application/octet-stream",
				"x-file-name": encodeURIComponent("本地音色.wav"),
				"x-voice-name": encodeURIComponent("本地音色"),
				"x-ref-text": encodeURIComponent("参考转录"),
			},
			body: Buffer.from("RIFF-local-voice"),
		});
		assert.equal(added.status, 200);
		const list = await added.json();
		const mine = list.voices.find((voice) => voice.name === "本地音色");
		assert.ok(mine, "the uploaded voice is registered");
		assert.match(mine.refAudio, new RegExp(`^${mockS3Base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/nife/tts-voices/voice-[0-9a-f]{12}\.wav$`), mine.refAudio);
		assert.equal(s3Hits.length, 1, "the voice audio rode to the upstream despite the switch");
	} finally {
		mockS3.closeAllConnections?.();
		await new Promise((resolve) => mockS3.close(resolve));
		await s3ConfigPost(base, bridge.token, { upstream: null, modelUrls: false });
	}
});

test("images fall back to base64 when no usable upstream S3 is configured", async () => {
	const { bridge, base } = bridgeBase();
	assert.equal((await s3ConfigPost(base, bridge.token, { enabled: true, modelUrls: false, upstream: null })).status, 200);
	const handler = handlers.get("before_provider_request");
	const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==", "base64");
	const data = png.toString("base64");
	const payload = { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${data}` } }] }] };
	// with no upstream S3 the provider payload stays inline base64
	assert.equal(await handler({ type: "before_provider_request", payload }, ctx), undefined);

	const previousModel = ctx.model;
	ctx.model = { id: "vision-test", input: ["text", "image"] };
	try {
		// a base64 prompt keeps inline data and gains no S3 url
		assert.equal((await fetch(`${base}/api/prompt?t=${bridge.token}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "look", images: [{ name: "shot.png", mimeType: "image/png", data }] }),
		})).status, 200);
		let image = sentMessages.at(-1).find((block) => block.type === "image");
		assert.equal(image.data, data);
		assert.equal(image.url, undefined);

		// even a key/url reference falls back to inline data without a valid upstream
		const uploaded = await uploadFile(base, bridge.token, "shot.png", png);
		const answer = await uploaded.json();
		assert.equal(answer.upstream, false);
		assert.equal((await fetch(`${base}/api/prompt?t=${bridge.token}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "look", images: [{ name: "shot.png", mimeType: "image/png", key: answer.key, url: answer.url }] }),
		})).status, 200);
		image = sentMessages.at(-1).find((block) => block.type === "image");
		assert.equal(image.data, data);
		assert.equal(image.url, undefined);
		assert.equal(image.key, undefined);
	} finally {
		ctx.model = previousModel;
	}
});

test("an upstream S3 without the modelUrls switch still carries images as base64", async () => {
	const { bridge, base } = bridgeBase();
	// a valid-looking upstream, but the switch stays off: inference services that cannot fetch a URL
	// are the common case, so nothing may hand them one
	assert.equal((await s3ConfigPost(base, bridge.token, {
		enabled: true,
		modelUrls: false,
		upstream: { endpoint: "http://127.0.0.1:1", bucket: "nife", region: "us-east-1", accessKey: "UPKEY", secretKey: "UPSECRET" },
	})).status, 200);
	const handler = handlers.get("before_provider_request");
	const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==", "base64");
	const data = png.toString("base64");
	const payload = { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${data}` } }] }] };
	// the rewrite hook stays out while the switch is off
	assert.equal(await handler({ type: "before_provider_request", payload }, ctx), undefined);
	const previousModel = ctx.model;
	ctx.model = { id: "vision-test", input: ["text", "image"] };
	try {
		assert.equal((await fetch(`${base}/api/prompt?t=${bridge.token}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ text: "look", images: [{ name: "shot.png", mimeType: "image/png", data }] }),
		})).status, 200);
		const image = sentMessages.at(-1).find((block) => block.type === "image");
		assert.ok(image, "the image reached the session as a block");
		assert.equal(image.data, data);
		assert.equal(image.url, undefined, "no S3 url rides along while the switch is off");
	} finally {
		ctx.model = previousModel;
		await s3ConfigPost(base, bridge.token, { upstream: null, modelUrls: false });
	}
});

test("a configured upstream S3 carries images by URL in prompts and provider payloads", async () => {
	const { bridge, base } = bridgeBase();
	const received = [];
	const mockS3 = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			const body = Buffer.concat(chunks);
			received.push({ method: req.method, url: req.url ?? "", body });
			res.writeHead(req.method === "PUT" ? 200 : 204);
			res.end();
		});
	});
	await new Promise((resolve) => mockS3.listen(0, "127.0.0.1", resolve));
	const mockS3Base = `http://127.0.0.1:${mockS3.address().port}`;
	try {
		assert.equal((await s3ConfigPost(base, bridge.token, {
			enabled: true,
			modelUrls: true,
			upstream: { endpoint: mockS3Base, bucket: "nife", region: "us-east-1", accessKey: "UPKEY", secretKey: "UPSECRET" },
		})).status, 200);
		const png = Buffer.concat([
			Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==", "base64"),
			Buffer.from("upstream"),
		]);
		const uploaded = await uploadFile(base, bridge.token, "shot.png", png);
		assert.equal(uploaded.status, 200);
		const answer = await uploaded.json();
		assert.equal(answer.upstream, true);
		assert.ok(answer.key, "upload answers with the store key");
		assert.equal(answer.url, `${mockS3Base}/nife/${answer.key}`);
		assert.equal(received.length, 1);
		assert.equal(received[0].method, "PUT");
		assert.equal(received[0].url, `/nife/${answer.key}`);
		assert.deepEqual(received[0].body, png);

		const previousModel = ctx.model;
		ctx.model = { id: "vision-test", input: ["text", "image"] };
		try {
			const response = await fetch(`${base}/api/prompt?t=${bridge.token}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					text: "look at this",
					images: [{ name: "shot.png", mimeType: "image/png", key: answer.key, url: answer.url }],
				}),
			});
			assert.equal(response.status, 200);
			const image = sentMessages.at(-1).find((block) => block.type === "image");
			assert.ok(image, "the uploaded image became an ImageContent block");
			assert.equal(image.data, png.toString("base64"));
			assert.equal(image.url, answer.url);
			assert.equal(image.key, answer.key);
		} finally {
			ctx.model = previousModel;
		}

		// provider payload rewrite uses the upstream URL for OpenAI and Anthropic shapes
		const handler = handlers.get("before_provider_request");
		assert.equal(typeof handler, "function", "the bridge registers the payload hook");
		const data = png.toString("base64");
		const payload = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "image_url", image_url: { url: `data:image/png;base64,${data}` } },
						{ type: "text", text: "look" },
					],
				},
			],
		};
		const rewritten = await handler({ type: "before_provider_request", payload }, ctx);
		assert.ok(rewritten && rewritten !== payload);
		const url = rewritten.messages[0].content[0].image_url.url;
		assert.equal(url, answer.url);
		assert.equal(rewritten.messages[0].content[1].text, "look");
		const anthropic = await handler(
			{
				type: "before_provider_request",
				payload: {
					messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }] }],
				},
			},
			ctx,
		);
		assert.deepEqual(anthropic.messages[0].content[0].source, { type: "url", url });
		assert.equal(received.length, 1, "the cached image URL avoids a second upload");
	} finally {
		mockS3.closeAllConnections?.();
		await new Promise((resolve) => mockS3.close(resolve));
		await s3ConfigPost(base, bridge.token, { upstream: null, modelUrls: false });
	}
});

test("the TTS reference upload stores the picked audio on a persistent local path", async () => {
	const { bridge, base } = bridgeBase();
	const response = await fetch(`${base}/api/tts/reference?t=${bridge.token}`, {
		method: "POST",
		headers: {
			"content-type": "application/octet-stream",
			"x-file-name": encodeURIComponent("我的参考.wav"),
		},
		body: Buffer.from("RIFF-reference-bytes"),
	});
	assert.equal(response.status, 200);
	const answer = await response.json();
	// the locator is a generated name under the persistent voice-audio dir, never the upload name
	assert.ok(answer.path.startsWith(join(scratch, "webui", "tts-voices")), answer.path);
	assert.match(answer.path, /ref-[0-9a-f]{12}\.wav$/);
	assert.equal(answer.name, "我的参考.wav");
	assert.equal(await readFile(answer.path, "utf8"), "RIFF-reference-bytes");
	// an empty body is refused
	const empty = await fetch(`${base}/api/tts/reference?t=${bridge.token}`, { method: "POST", body: Buffer.alloc(0) });
	assert.equal(empty.status, 400);
});

test("voice transcription answers a picked reference file through the Omni model", async () => {
	const { bridge, base } = bridgeBase();
	const hits = [];
	const mockOmni = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			hits.push({ url: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ choices: [{ message: { content: " 这是参考音频的转写文本 " } }] }));
		});
	});
	await new Promise((resolve) => mockOmni.listen(0, "127.0.0.1", resolve));
	const modelsPath = join(scratch, "agent", "models.json");
	let previous = null;
	try {
		previous = await readFile(modelsPath, "utf8");
	} catch {
		previous = null;
	}
	try {
		// the standalone voiceInput record is all the transcription endpoint needs
		await writeFile(modelsPath, JSON.stringify({
			voiceInput: {
				url: `http://127.0.0.1:${mockOmni.address().port}`,
				apiKey: "test-key",
				model: "Qwen/Qwen3-Omni",
				// an explicit language must not pin the reference transcription: it auto-detects
				language: "zh",
			},
		}));
		const header = Buffer.alloc(44);
		header.write("RIFF", 0);
		header.writeUInt32LE(36 + 64, 4);
		header.write("WAVE", 8);
		const wav = Buffer.concat([header, Buffer.alloc(64)]);
		const response = await fetch(`${base}/api/voice/transcribe?t=${bridge.token}`, {
			method: "POST",
			headers: { "content-type": "audio/wav" },
			body: wav,
		});
		assert.equal(response.status, 200, await response.clone().text());
		const answer = await response.json();
		assert.equal(answer.text, "这是参考音频的转写文本");
		assert.equal(hits.length, 1);
		assert.match(hits[0].url, /chat\/completions$/);
		const payload = JSON.parse(hits[0].body);
		assert.equal(payload.model, "Qwen/Qwen3-Omni", "the record's model id goes out in the request");
		const prompt = payload.messages[0].content[0].text;
		assert.match(prompt, /ASR/);
		assert.match(prompt, /automatically detect the spoken language/i);
		assert.match(prompt, /faithfully and verbatim/i);
		assert.doesNotMatch(prompt, /\bzh\b/, "the reference transcription auto-detects its language");
		const part = payload.messages[0].content[1];
		assert.equal(part.type, "input_audio", "the default shape is inline base64");
		assert.equal(part.input_audio.format, "wav");
		assert.equal(Buffer.from(part.input_audio.data, "base64").toString("hex"), wav.toString("hex"));
		// a non-WAV body is refused before any model call
		const bad = await fetch(`${base}/api/voice/transcribe?t=${bridge.token}`, { method: "POST", body: Buffer.from("not-a-wav") });
		assert.equal(bad.status, 400);
		assert.equal(hits.length, 1, "the rejected body never reached the model");
	} finally {
		mockOmni.closeAllConnections?.();
		await new Promise((resolve) => mockOmni.close(resolve));
		if (previous === null) await rm(modelsPath, { force: true });
		else await writeFile(modelsPath, previous);
	}
});

test("reference transcription keeps the audio inline base64 even when modelUrls would stage ASR audio", async () => {
	const { bridge, base } = bridgeBase();
	const omniHits = [];
	const s3Hits = [];
	const mockOmni = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			omniHits.push(Buffer.concat(chunks).toString("utf8"));
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ choices: [{ message: { content: "参考转写" } }] }));
		});
	});
	const mockS3 = createServer((req, res) => {
		req.on("data", () => {});
		req.on("end", () => {
			s3Hits.push(req.url ?? "");
			res.writeHead(200);
			res.end();
		});
	});
	await new Promise((resolve) => mockOmni.listen(0, "127.0.0.1", resolve));
	await new Promise((resolve) => mockS3.listen(0, "127.0.0.1", resolve));
	const modelsPath = join(scratch, "agent", "models.json");
	let previous = null;
	try {
		previous = await readFile(modelsPath, "utf8");
	} catch {
		previous = null;
	}
	try {
		await s3ConfigPost(base, bridge.token, {
			enabled: true,
			modelUrls: true,
			upstream: {
				endpoint: `http://127.0.0.1:${mockS3.address().port}`,
				bucket: "nife", region: "us-east-1", accessKey: "UPKEY", secretKey: "UPSECRET",
			},
		});
		await writeFile(modelsPath, JSON.stringify({
			voiceInput: {
				url: `http://127.0.0.1:${mockOmni.address().port}`,
				apiKey: "test-key",
				model: "LFM3-Omni-2B",
				language: "auto",
			},
		}));
		const header = Buffer.alloc(44);
		header.write("RIFF", 0);
		header.writeUInt32LE(36 + 32, 4);
		header.write("WAVE", 8);
		const wav = Buffer.concat([header, Buffer.alloc(32)]);
		const response = await fetch(`${base}/api/voice/transcribe?t=${bridge.token}`, {
			method: "POST", headers: { "content-type": "audio/wav" }, body: wav,
		});
		assert.equal(response.status, 200, await response.clone().text());
		assert.equal((await response.json()).text, "参考转写");
		assert.equal(s3Hits.length, 0, "the ASR clip is never staged to S3 for the model");
		assert.equal(omniHits.length, 1);
		const payload = JSON.parse(omniHits[0]);
		const part = payload.messages[0].content[1];
		assert.equal(part.type, "input_audio");
		assert.equal(Buffer.from(part.input_audio.data, "base64").toString("hex"), wav.toString("hex"));
	} finally {
		mockOmni.closeAllConnections?.();
		await new Promise((resolve) => mockOmni.close(resolve));
		mockS3.closeAllConnections?.();
		await new Promise((resolve) => mockS3.close(resolve));
		if (previous === null) await rm(modelsPath, { force: true });
		else await writeFile(modelsPath, previous);
		await s3ConfigPost(base, bridge.token, { upstream: null, modelUrls: false });
	}
});

test("modelhub sync merges the hub voice library into the local one", async () => {
	const { bridge, base } = bridgeBase();
	let remotePayload = {
		providers: {
			Hub: { baseUrl: "https://hub.example/v1", api: "openai-completions", apiKey: "k", models: [] },
		},
		ttsVoices: {
			active: "r3",
			random: true,
			voices: [
				{ id: "v1", name: "甲（新）", refAudio: "https://s3.example/1-new.wav", refText: "one-new" },
				{ id: "remote-b", name: "乙", refAudio: "https://s3.example/2-new.wav", refText: "two-new", isDefault: true },
				{ id: "r3", name: "丙", refAudio: "https://s3.example/3.wav", refText: "three" },
			],
		},
	};
	const mockHub = createServer((req, res) => {
		if (req.url === "/api/models.json") {
			res.writeHead(200, { "content-type": "application/json", "x-models-version": "9" });
			res.end(JSON.stringify(remotePayload));
			return;
		}
		res.writeHead(404);
		res.end();
	});
	await new Promise((resolve) => mockHub.listen(0, "127.0.0.1", resolve));
	const modelsPath = join(scratch, "agent", "models.json");
	let previous = null;
	try {
		previous = await readFile(modelsPath, "utf8");
	} catch {
		previous = null;
	}
	try {
		await writeFile(modelsPath, JSON.stringify({
			providers: {},
			ttsVoices: {
				active: "v1",
				random: false,
				voices: [
					{ id: "v1", name: "甲", refAudio: "https://s3.example/1.wav", refText: "one", isDefault: true },
					{ id: "v2", name: "乙", refAudio: "https://s3.example/2.wav", refText: "two-old" },
					{ id: "local-only", name: "本机", refAudio: "https://s3.example/local.wav", refText: "local" },
				],
			},
		}));
		const saved = await fetch(`${base}/api/modelhub?t=${bridge.token}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ url: `http://127.0.0.1:${mockHub.address().port}`, username: "alice", password: "secret" }),
		});
		assert.equal(saved.status, 200);
		const sync = await fetch(`${base}/api/modelhub/sync?t=${bridge.token}`, { method: "POST" });
		assert.equal(sync.status, 200, await sync.clone().text());
		const data = await sync.json();
		const result = data.results.find((entry) => entry.doc === "tts-voices");
		assert.ok(result, "the sync reports the voice library section");
		assert.equal(result.status, "synced");
		const root = JSON.parse(await readFile(modelsPath, "utf8"));
		assert.ok(root.providers.Hub, "the catalog still comes from the hub");
		assert.deepEqual(root.ttsVoices.voices.map((voice) => voice.id), ["v1", "v2", "local-only", "r3"]);
		assert.equal(root.ttsVoices.voices.find((voice) => voice.id === "v1").refText, "one-new");
		// matching by name keeps the local id, hub metadata wins
		assert.equal(root.ttsVoices.voices.find((voice) => voice.id === "v2").refText, "two-new");
		// local-only voice survives, hub-only voice is appended
		assert.equal(root.ttsVoices.voices.find((voice) => voice.id === "local-only").refText, "local");
		assert.equal(root.ttsVoices.voices.find((voice) => voice.id === "r3").name, "丙");
		assert.equal(root.ttsVoices.voices.find((voice) => voice.isDefault)?.id, "v2");
		assert.equal(root.ttsVoices.active, "v1", "the local selection is preserved");
		assert.equal(root.ttsVoices.random, false);
		// a hub without a voice library leaves the local one untouched
		remotePayload = { providers: remotePayload.providers };
		const second = await fetch(`${base}/api/modelhub/sync?t=${bridge.token}`, { method: "POST" });
		assert.equal(second.status, 200);
		const secondData = await second.json();
		assert.equal(secondData.results.find((entry) => entry.doc === "tts-voices")?.status, "skipped");
		assert.deepEqual(JSON.parse(await readFile(modelsPath, "utf8")).ttsVoices, root.ttsVoices);
	} finally {
		mockHub.closeAllConnections?.();
		await new Promise((resolve) => mockHub.close(resolve));
		if (previous === null) await rm(modelsPath, { force: true });
		else await writeFile(modelsPath, previous);
	}
});

test("editing a voice replaces it in place, by JSON text or multipart audio", async () => {
	const { bridge, base } = bridgeBase();
	const s3Hits = [];
	const mockS3 = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			s3Hits.push({ method: req.method, url: req.url ?? "", body: Buffer.concat(chunks) });
			res.writeHead(req.method === "PUT" ? 200 : 204);
			res.end();
		});
	});
	await new Promise((resolve) => mockS3.listen(0, "127.0.0.1", resolve));
	const mockS3Base = `http://127.0.0.1:${mockS3.address().port}`;
	let voiceId = "";
	try {
		// upstream configured: voice audio rides to it as a URL
		assert.equal((await s3ConfigPost(base, bridge.token, {
			enabled: true,
			upstream: { endpoint: mockS3Base, bucket: "nife", region: "us-east-1", accessKey: "UPKEY", secretKey: "UPSECRET" },
		})).status, 200);
		const added = await fetch(`${base}/api/tts/voices?t=${bridge.token}`, {
			method: "POST",
			headers: {
				"content-type": "application/octet-stream",
				"x-file-name": encodeURIComponent("编辑测试.wav"),
				"x-voice-name": encodeURIComponent("编辑测试"),
				"x-ref-text": encodeURIComponent("第一版文本"),
			},
			body: Buffer.from("RIFF-first"),
		});
		assert.equal(added.status, 200);
		let list = await added.json();
		const voice = list.voices.find((v) => v.name === "编辑测试");
		assert.ok(voice, "the voice is registered");
		voiceId = voice.id;
		const firstUrl = voice.refAudio;
		// JSON edit: same id, new name/text, the stored locator is kept
		const edited = await fetch(`${base}/api/tts/voices?t=${bridge.token}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: voiceId, name: "改名后", refAudio: firstUrl, refText: "第二版文本" }),
		});
		assert.equal(edited.status, 200);
		list = await edited.json();
		const renamed = list.voices.find((v) => v.id === voiceId);
		assert.ok(renamed, "the edit replaces in place (same id)");
		assert.equal(renamed.name, "改名后");
		assert.equal(renamed.refText, "第二版文本");
		assert.equal(renamed.refAudio, firstUrl);
		assert.equal(list.voices.filter((v) => v.id === voiceId).length, 1, "no duplicate voice was added");
		// multipart edit: x-voice-id swaps the audio, name/text carried along
		const swapped = await fetch(`${base}/api/tts/voices?t=${bridge.token}`, {
			method: "POST",
			headers: {
				"content-type": "application/octet-stream",
				"x-file-name": encodeURIComponent("新音频.wav"),
				"x-voice-name": encodeURIComponent("改名后"),
				"x-ref-text": encodeURIComponent("第三版文本"),
				"x-voice-id": encodeURIComponent(voiceId),
			},
			body: Buffer.from("RIFF-second"),
		});
		assert.equal(swapped.status, 200);
		list = await swapped.json();
		const final = list.voices.find((v) => v.id === voiceId);
		assert.ok(final, "the swap keeps the same voice slot");
		assert.equal(final.refText, "第三版文本");
		assert.notEqual(final.refAudio, firstUrl, "the audio locator changed");
		assert.equal(s3Hits.filter((h) => h.body.toString() === "RIFF-second").length, 1, "the new bytes rode to the upstream");
	} finally {
		mockS3.closeAllConnections?.();
		await new Promise((resolve) => mockS3.close(resolve));
		if (voiceId) {
			await fetch(`${base}/api/tts/voices?id=${encodeURIComponent(voiceId)}&t=${bridge.token}`, { method: "DELETE" });
		}
		await s3ConfigPost(base, bridge.token, { upstream: null });
	}
});
