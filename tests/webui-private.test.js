// Integration test for the 隐私对话 (private conversation) flow: the bridge really starts, really
// answers /api/new with private:true, and really keeps the whole conversation in memory - no
// .jsonl anywhere - until it is closed.
//
// The extension is TypeScript beyond what node's type stripper accepts and it imports `typebox`,
// which lives inside nife's own install; its startup also wants to open a browser and query git.
// So this file resolves typebox through nife-coding-agent, shims node:child_process, and points
// NIFE_CODING_AGENT_DIR at a scratch directory before importing - everything the bridge could
// write then lands under the scratch dir, which is what makes the "nothing on disk" assertion
// exact. Run with: node --experimental-transform-types --test tests/webui-private.test.js

import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks, createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// `typebox` is nife's dependency, invisible to this repo's strict node_modules layout: resolve it
// from inside nife's own install. (The package is ESM-only, so the entry comes from import.meta.)
let nifeEntryUrl;
let typeboxUrl;
try {
	nifeEntryUrl = process.env.NIFE_WEBUI_TEST_ENTRY
		? pathToFileURL(process.env.NIFE_WEBUI_TEST_ENTRY).href
		: import.meta.resolve("nife-coding-agent");
	typeboxUrl = pathToFileURL(createRequire(fileURLToPath(nifeEntryUrl)).resolve("typebox")).href;
} catch {
	nifeEntryUrl = undefined;
	typeboxUrl = undefined;
}

const scratch = await mkdtemp(join(tmpdir(), "nife-webui-private-"));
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

// A shimmed child_process: the startup path must not open a browser, run git or scan ports.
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

// The installed nife package can be older than what this extension is written against: two names
// the flow under test never calls are stubbed so the module links, everything else is the real
// package. (A dev nife from the monorepo has all of them; the stubs then simply go unused.)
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
		if (specifier === "node:child_process" && context.parentURL !== shimUrl) return { url: shimUrl, shortCircuit: true };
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
		sendUserMessage() {},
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
		modelRegistry: { getAvailable: () => [], find: () => undefined },
		scopedModels: [],
		model: undefined,
		thinkingLevel: "off",
		getContextUsage: () => null,
		compact() {},
	};
	webui(api);
	return { handlers, ctx };
}

/** Every .jsonl under the scratch tree: the private flow must never add one. */
async function jsonlFiles() {
	const found = [];
	const walk = async (dir) => {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) await walk(path);
			else if (entry.name.endsWith(".jsonl")) found.push(path);
		}
	};
	await walk(scratch);
	return found;
}

test("private mode: click creates the conversation at once, on disk nothing", async (t) => {
	const bridge = globalThis.__nifeWebui;
	assert.ok(bridge, "the bridge did not start");
	const base = `http://127.0.0.1:${bridge.port}`;
	const call = async (method, path, body, sid) => {
		const response = await fetch(`${base}/api/${path}?t=${bridge.token}&sid=${encodeURIComponent(sid ?? "host")}`, {
			method,
			headers: { "content-type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		let data = null;
		try {
			data = await response.json();
		} catch {
			// plain-text answers
		}
		return { status: response.status, data };
	};

	// The switch: one request, and the conversation exists - in memory.
	const created = await call("POST", "new", { cwd: projectDir, mode: "work", private: true });
	assert.equal(created.status, 200);
	assert.equal(created.data?.private, true, "the bridge must confirm the session is private");
	assert.ok(created.data?.sid, "no sid came back");
	assert.match(created.data?.path ?? "", /^private:/, "the path is a label, not a file");

	const state = await call("GET", "state", undefined, created.data.sid);
	assert.equal(state.status, 200);
	assert.equal(state.data?.private, true);
	assert.equal(state.data?.sessionFile, undefined, "a private session has no file");
	assert.equal(state.data?.mode, "work");
	assert.equal(state.data?.cwd, projectDir);
	assert.ok(state.data.runningSessions.some(row => row.sid === created.data.sid && row.private && !row.running));

	assert.deepEqual(await jsonlFiles(), [], "a private conversation must not write any session file");

	// Switching back works by sid - there is no path to attach by.
	const reattached = await call("POST", "attach", { sid: created.data.sid });
	assert.equal(reattached.status, 200);
	assert.equal(reattached.data?.sid, created.data.sid);
	assert.equal(reattached.data?.private, true);

	// Closing it leaves nothing behind - there was never a file to delete.
	const closed = await call("POST", "close", { sid: created.data.sid });
	assert.equal(closed.status, 200);
	const gone = await call("GET", "state", undefined, created.data.sid);
	assert.equal(gone.status, 404, "a closed private conversation is gone");
	assert.deepEqual(await jsonlFiles(), [], "closing must not leave a record either");

	// Chat is private too - the same no-file guarantee, with the chat runtime's rules.
	const chatPrivate = await call("POST", "new", { cwd: projectDir, mode: "chat", private: true });
	assert.equal(chatPrivate.status, 200);
	assert.equal(chatPrivate.data?.private, true);
	assert.match(chatPrivate.data?.path ?? "", /^private:/, "the path is a label, not a file");
	const chatState = await call("GET", "state", undefined, chatPrivate.data.sid);
	assert.equal(chatState.status, 200);
	assert.equal(chatState.data?.mode, "chat");
	assert.equal(chatState.data?.private, true);
	assert.equal(chatState.data?.sessionFile, undefined, "a private chat has no file");
	assert.equal((await call("POST", "close", { sid: chatPrivate.data.sid })).status, 200);
	assert.deepEqual(await jsonlFiles(), [], "a private chat must not write any session file either");

	// Agent stays recorded: asking for privacy there is an error, not a quiet downgrade.
	const rejected = await call("POST", "new", { cwd: projectDir, mode: "agent", private: true });
	assert.equal(rejected.status, 400);
	t.diagnostic?.("private flow verified");
});

test("a normal new session still writes its file", async () => {
	const bridge = globalThis.__nifeWebui;
	assert.ok(bridge, "the bridge did not start");
	const base = `http://127.0.0.1:${bridge.port}`;
	const response = await fetch(`${base}/api/new?t=${bridge.token}&sid=host`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ cwd: projectDir, mode: "work" }),
	});
	assert.equal(response.status, 200);
	const data = await response.json();
	assert.notEqual(data.private, true);
	assert.match(data.path ?? "", /\.jsonl$/, "an ordinary conversation is a real file");
	const files = await jsonlFiles();
	assert.ok(files.some((file) => file === data.path || file.endsWith(data.path.split(/[\\/]/).pop())), "the header file exists");
});

function request(path, sid = "host", body) {
	const { port, token } = globalThis.__nifeWebui;
	const url = new URL(path, `http://127.0.0.1:${port}/api/`);
	url.searchParams.set("sid", sid);
	url.searchParams.set("t", token);
	return fetch(url, body ? { method: "POST", body: JSON.stringify(body) } : {});
}

test("sidebar and workspace selection use the requesting tab, even with another tab focused", async () => {
	const cwd = join(scratch, "other-project");
	const chat = await (await request("new", "host", { mode: "chat", cwd })).json();
	const [hostGroups, chatGroups, chatSessions, unknown] = await Promise.all([
		request("groups"), request("groups", chat.sid), request("sessions", chat.sid), request("groups", "missing"),
	]);
	const host = await hostGroups.json();
	assert.equal(host.mode, "work");
	assert.equal(host.current, projectDir);
	assert.equal((await chatGroups.json()).mode, "chat");
	assert.equal((await chatSessions.json()).current, chat.path);
	assert.equal(unknown.status, 404);
	const task = await (await request("new", "host", { cwd: "relative" })).json();
	assert.equal(task.cwd, join(projectDir, "relative"));
	assert.equal(task.mode, "work");
	const mode = await (await request("mode", chat.sid, { mode: "work" })).json();
	const snapshot = await (await request("state", mode.sid)).json();
	assert.equal(snapshot.cwd, cwd);
});

test("switching workspace lands on a new empty conversation, reusing a still-empty one", async t => {
	const bridge = globalThis.__nifeWebui;
	const previous = bridge.workspaceFiles;
	t.after(() => {
		bridge.workspaceFiles = previous;
	});
	bridge.workspaceFiles = {};
	const chatDir = join(scratch, "webui", "chat");
	const chatFiles = async () => {
		try {
			return (await readdir(chatDir)).filter((name) => name.endsWith(".jsonl")).length;
		} catch {
			return 0;
		}
	};
	const baseline = await chatFiles();

	// The host has no file of its own here: the first switch to Chat creates a fresh empty one.
	const toChat = await (await request("mode", "host", { mode: "chat" })).json();
	assert.ok(toChat.sid && toChat.sid !== "host", "a new conversation, not the host");
	assert.match(toChat.path ?? "", /\.jsonl$/, "the fresh conversation is a real file");
	assert.equal(await chatFiles(), baseline + 1, "exactly one new chat file");

	// Back to Work: another fresh empty conversation.
	const toWork = await (await request("mode", toChat.sid, { mode: "work" })).json();
	assert.ok(toWork.sid && toWork.sid !== toChat.sid);
	assert.match(toWork.path ?? "", /\.jsonl$/);

	// Work -> Chat again: the chat conversation is still empty, so it is reused - no second file.
	const backToChat = await (await request("mode", toWork.sid, { mode: "chat" })).json();
	assert.equal(backToChat.sid, toChat.sid, "the still-empty chat conversation is reused");
	assert.equal(backToChat.path, toChat.path);
	assert.equal(await chatFiles(), baseline + 1, "reusing must not create another file");

	// Once it holds a message, switching away and back creates a new empty conversation instead.
	await writeFile(toChat.path, JSON.stringify({ type: "message", id: "m1" }) + "\n", { flag: "a" });
	const away = await (await request("mode", backToChat.sid, { mode: "work" })).json();
	const fresh = await (await request("mode", away.sid, { mode: "chat" })).json();
	assert.notEqual(fresh.sid, toChat.sid, "a used conversation is not landed on again");
	assert.notEqual(fresh.path, toChat.path);
	assert.equal(await chatFiles(), baseline + 2, "the fresh conversation gets its own file");
});

test("scanning a temp directory hides sessions without deleting a different process's file", async () => {
	const dir = join(scratch, "webui", "work");
	const path = join(dir, "from-another-process.jsonl");
	await writeFile(path, JSON.stringify({ type: "session", id: "temp", cwd: projectDir }) + "\n");
	globalThis.__nifeWebui.sessionIndexCache = {};
	const result = await (await request("groups")).json();
	assert.equal(result.groups.length, 0);
	assert.ok((await jsonlFiles()).includes(path));
});

test("concurrent pin updates preserve both workspaces", async () => {
	const modes = ["work", "chat", "agent"];
	const writes = await Promise.all(modes.map(mode => request("pins", "host", { mode, paths: [mode + ",one.jsonl"] })));
	for (const write of writes) assert.equal(write.status, 200);
	for (const mode of modes) {
		const data = await (await request("pins?mode=" + mode)).json();
		assert.deepEqual(data.paths, [mode + ",one.jsonl"]);
	}
});

async function stream(t) {
	const response = await request("events");
	assert.equal(response.status, 200);
	const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
	t.after(() => reader.cancel());
	let buffer = "";
	return async function next(type) {
		while (true) {
			while (!buffer.includes("\n\n")) {
				const { value, done } = await reader.read();
				assert.equal(done, false);
				buffer += value;
			}
			const end = buffer.indexOf("\n\n");
			const frame = buffer.slice(0, end);
			buffer = buffer.slice(end + 2);
			const data = frame.split("\n").find(line => line.startsWith("data: "));
			if (!data) continue;
			const payload = JSON.parse(data.slice(6));
			if (payload.type === type) return payload;
		}
	};
}

test("SSE prompts survive reconnect, settle once across tabs, and support abort and timeout", { timeout: 5000 }, async t => {
	const next = await stream(t);
	await next("dialogs");
	const first = ctx.ui.confirm("first", "proceed?");
	const controller = new AbortController();
	const second = ctx.ui.input("second", "", { signal: controller.signal });
	const one = await next("dialog");
	const two = await next("dialog");
	const other = await stream(t);
	assert.deepEqual((await other("dialogs")).dialogs.map(d => d.id), [one.id, two.id]);
	assert.equal((await request("dialog", "host", { id: one.id, value: false })).status, 200);
	assert.equal(await first, false);
	assert.equal((await other("dialog_closed")).id, one.id);
	assert.equal((await request("dialog", "host", { id: one.id, value: true })).status, 404);
	controller.abort();
	assert.equal(await second, undefined);
	assert.equal((await other("dialog_closed")).id, two.id);
	assert.equal(await ctx.ui.confirm("timeout", "", { timeout: 10 }), false);
	assert.equal(globalThis.__nifeWebui.pending.size, 0);
});

test("wire deltas omit the provider's growing partial message and metadata skips the live text", { timeout: 5000 }, async t => {
	const next = await stream(t);
	await next("dialogs");
	handlers.get("message_start")({ message: { role: "assistant", content: [] } });
	handlers.get("message_update")({ assistantMessageEvent: { type: "text_delta", delta: "ok", partial: { text: "x".repeat(100000) } } });
	const update = await next("message_update");
	assert.deepEqual(update.delta, { type: "text_delta", delta: "ok" });
	const full = await (await request("state")).json();
	assert.equal(full.live.text, "ok");
	const meta = await (await request("state?meta=1")).json();
	assert.deepEqual(meta.messages, []);
	assert.equal(meta.live, undefined);
	assert.ok(meta.eventId >= full.eventId);
});

test("a stale terminal prompt cannot land in a different conversation", async () => {
	const stale = await request("prompt", "host", { text: "older draft", sessionId: "previous" });
	assert.equal(stale.status, 409);
	assert.match(await stale.text(), /会话已切换/);
	const current = await request("prompt", "host", { text: "current", sessionId: "host-under-test" });
	assert.equal(current.status, 200);
});

test("snapshots preserve a stop even when no SSE client was attached", async () => {
	handlers.get("agent_settled")({ aborted: true });
	const full = await (await request("state")).json();
	const meta = await (await request("state?meta=1")).json();
	assert.ok(full.lastAbortId);
	assert.equal(meta.lastAbortId, full.lastAbortId);
	handlers.get("agent_settled")({ aborted: true });
	assert.notEqual((await (await request("state")).json()).lastAbortId, full.lastAbortId);
});

test("only fingerprinted static files are immutable", async () => {
	const { port } = globalThis.__nifeWebui;
	const root = `http://127.0.0.1:${port}/`;
	const html = await fetch(root);
	assert.equal(html.headers.get("cache-control"), "no-store");
	const src = (await html.text()).match(/src="([^"]+\.js)"/)?.[1];
	assert.ok(src);
	const js = await fetch(new URL(src, root));
	assert.match(js.headers.get("cache-control"), /immutable/);
	await js.body.cancel();
});

// Exercise real SessionManager persistence, including exclusive first-file creation.
async function terminalFixture(t) {
	const { SessionManager } = await import("nife-coding-agent");
	const bridge = globalThis.__nifeWebui;
	const previous = { manager: ctx.sessionManager, persisted: bridge.persistedFile, files: bridge.workspaceFiles };
	t.after(() => {
		ctx.sessionManager = previous.manager;
		bridge.persistedFile = previous.persisted;
		bridge.workspaceFiles = previous.files;
	});
	bridge.workspaceFiles = {};
	const dir = join(scratch, "terminal");
	await mkdir(dir, { recursive: true });
	ctx.sessionManager = SessionManager.create(projectDir, dir);
	await handlers.get("session_start")({ reason: "new" }, ctx);
	const sends = [];
	t.mock.method(bridge.api, "sendUserMessage", text => {
		if (text.startsWith("/webui-session ")) {
			return handlers.get("webui-session")(text.slice("/webui-session ".length), {
				async switchSession(path) {
					ctx.sessionManager = SessionManager.open(path);
					return { cancelled: false };
				},
				async navigateTree(id) {
					const parent = ctx.sessionManager.getEntry(id).parentId;
					if (parent) ctx.sessionManager.branch(parent);
					else ctx.sessionManager.resetLeaf();
					return { cancelled: false };
				},
			});
		}
		sends.push(text);
		const message = { role: "user", content: text, timestamp: Date.now() };
		handlers.get("message_end")({ message });
		ctx.sessionManager.appendMessage(message);
	});
	return { file: ctx.sessionManager.getSessionFile(), sessionId: ctx.sessionManager.getSessionId(), sends };
}

test("switching Work to Chat and back leaves the terminal's first write exclusive", async t => {
	const { file, sessionId } = await terminalFixture(t);
	const chat = await (await request("mode", "host", { mode: "chat" })).json();
	assert.ok(chat.sid && chat.sid !== "host");
	const work = await (await request("mode", chat.sid, { mode: "work" })).json();
	assert.equal(work.sid, "host");
	assert.equal(work.path, file);
	await assert.rejects(readFile(file), { code: "ENOENT" });
	assert.equal((await request("prompt", "host", { text: "first", sessionId })).status, 200);
	// Older CLI builds defer the exclusive write until the first assistant message.
	ctx.sessionManager.appendMessage({ role: "assistant", content: [], timestamp: Date.now() });
	const lines = (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line));
	assert.equal(lines.filter(row => row.type === "session").length, 1);
	assert.equal(lines.filter(row => row.message?.role === "user").length, 1);
});

test("a legacy pre-created terminal header is reopened without overwriting it", { timeout: 5000 }, async t => {
	const { file, sessionId, sends } = await terminalFixture(t);
	const header = { ...ctx.sessionManager.getHeader(), version: 3, timestamp: new Date(Date.now() + 9000).toISOString() };
	const original = JSON.stringify(header) + "\n";
	await writeFile(file, original, { flag: "wx" });
	const result = await request("prompt", "host", { text: "recovered", sessionId });
	assert.equal(result.status, 200, await result.text());
	assert.deepEqual(sends, ["recovered"]);
	assert.ok((await readFile(file, "utf8")).startsWith(original));
	assert.equal(ctx.sessionManager.getBranch().at(-1).message.content, "recovered");
});

test("a nonempty conflict never triggers automatic replacement or a new send", async t => {
	const { file, sessionId, sends } = await terminalFixture(t);
	const existing = JSON.stringify(ctx.sessionManager.getHeader()) + "\n" + JSON.stringify({ type: "message", id: "unrelated" }) + "\n";
	await writeFile(file, existing, { flag: "wx" });
	assert.equal((await request("prompt", "host", { text: "stop", sessionId })).status, 409);
	assert.deepEqual(sends, []);
	assert.equal(await readFile(file, "utf8"), existing);
});

test("identical prompts receive distinct editing IDs before the turn settles", { timeout: 5000 }, async t => {
	const { sessionId } = await terminalFixture(t);
	const next = await stream(t);
	const ids = new Set();
	for (let i = 0; i < 2; i++) {
		assert.equal((await request("prompt", "host", { text: "same", sessionId })).status, 200);
		const { message } = await next("message_end");
		const stamp = await next("entry_id");
		assert.ok(message.promptKey);
		assert.equal(stamp.promptKey, message.promptKey);
		assert.equal(stamp.entryId, ctx.sessionManager.getLeafId());
		ids.add(stamp.entryId);
	}
	assert.equal(ids.size, 2);
});

test("only an explicit edit of a verified prompt interrupts a running turn", { timeout: 5000 }, async t => {
	const { sessionId } = await terminalFixture(t);
	const entryId = ctx.sessionManager.appendMessage({ role: "user", content: "before", timestamp: 5 });
	let idle = false;
	t.mock.method(ctx, "isIdle", () => idle);
	const abort = t.mock.fn(() => setTimeout(() => { idle = true; }, 30));
	ctx.abort = abort;
	t.after(() => { delete ctx.abort; });
	assert.equal((await request("tree", "host", { entryId, sessionId })).status, 409);
	assert.equal((await request("tree", "host", { entryId, sessionId: "stale", interrupt: true })).status, 409);
	assert.equal((await request("tree", "host", { entryId: "unknown", sessionId, interrupt: true })).status, 404);
	assert.equal(abort.mock.callCount(), 0);
	const result = await request("tree", "host", { entryId, sessionId, interrupt: true });
	assert.equal(result.status, 200, await result.text());
	assert.equal(abort.mock.callCount(), 1);
	assert.equal((await request("prompt", "host", { text: "after", sessionId })).status, 200);
	assert.deepEqual(ctx.sessionManager.getBranch().map(e => e.message.content), ["after"]);
	assert.equal(ctx.sessionManager.getEntry(entryId).message.content, "before");
});

const modelsFile = join(scratch, "agent", "models.json");
const legacyImageFile = join(scratch, "agent", "image-gen.json");
const imageEndpoint = "https://image.invalid/v1";
const imageRequest = patch => request("image-gen/config", "host", patch);
const readImageGen = async () => JSON.parse(await readFile(modelsFile, "utf8")).imageGen ?? {};

// The image config lives in the imageGen section of models.json now.
async function setupImages(t, config) {
	await mkdir(join(scratch, "agent"), { recursive: true });
	// Awaited on purpose: a cleanup promise that lands after the next test wrote its own models.json
	// would delete that file, and the next test would then read a catalog that is not its own.
	t.after(async () => {
		await rm(modelsFile, { force: true });
		await rm(legacyImageFile, { force: true });
	});
	await writeFile(modelsFile, JSON.stringify(config ? { providers: {}, imageGen: config } : { providers: {} }));
}

test("image settings read existing defaults, preserve, rotate and remove the key without disclosing it", async t => {
	await setupImages(t, { endpoint: imageEndpoint + "/", apiKey: "old-secret", model: "first", custom: true });
	assert.deepEqual(await (await imageRequest()).json(), { endpoint: imageEndpoint, model: "first", size: "", hasKey: true, models: [] });
	const saved = await imageRequest({ expectedEndpoint: imageEndpoint, apiKey: "", size: " 1536 × 1024 ", model: "" });
	assert.deepEqual(await saved.json(), { endpoint: imageEndpoint, model: "", size: "1536x1024", hasKey: true, models: [] });
	const read = readImageGen;
	assert.equal((await read()).apiKey, "old-secret");
	const rotated = await imageRequest({ endpoint: "https://other.invalid/v1", apiKey: "next-secret", size: "AUTO" });
	assert.deepEqual(await rotated.json(), { endpoint: "https://other.invalid/v1", model: "", size: "auto", hasKey: true, models: [] });
	assert.equal((await read()).apiKey, "next-secret");
	assert.equal((await (await imageRequest({ clearKey: true, size: "" })).json()).hasKey, false);
	assert.deepEqual(await read(), { endpoint: "https://other.invalid/v1", model: "", size: "", custom: true });
});

test("image settings reject invalid or stale updates and leave unreadable files intact", async t => {
	const initial = { endpoint: imageEndpoint, apiKey: "test-only-key" };
	await setupImages(t, initial);
	for (const patch of [
		{ endpoint: "https://other.invalid" }, { expectedEndpoint: "", apiKey: "abc" },
		{ endpoint: "/", clearKey: true }, { endpoint: "file:///tmp", clearKey: true },
		{ endpoint: "https://private:password@image.invalid", apiKey: "abc" },
		{ endpoint: imageEndpoint + "?secret=test-only-key", apiKey: "abc" },
		{ size: "1x0" }, { size: "12 cm" }, { apiKey: "test-only-key\n" }, { model: 42 }, [],
	]) {
		const result = await imageRequest(patch);
		assert.equal(result.status, 400, JSON.stringify(patch));
		assert.doesNotMatch(await result.text(), /test-only-key|password/);
	}
	assert.equal(await readFile(modelsFile, "utf8"), JSON.stringify({ providers: {}, imageGen: initial }));
	await writeFile(modelsFile, "{broken");
	assert.equal((await imageRequest()).status, 400);
	assert.equal((await imageRequest({ model: "new" })).status, 400);
	assert.equal(await readFile(modelsFile, "utf8"), "{broken");
});

test("concurrent image settings saves merge independent fields", async t => {
	await setupImages(t);
	assert.deepEqual(await (await imageRequest()).json(), { endpoint: "", model: "", size: "", hasKey: false, models: [] });
	const updates = await Promise.all([imageRequest({ model: "model-a" }), imageRequest({ size: "512X512" })]);
	for (const result of updates) assert.equal(result.status, 200);
	assert.deepEqual(await (await imageRequest()).json(), { endpoint: "", model: "model-a", size: "512x512", hasKey: false, models: [] });
});

test("legacy image-gen.json is adopted into models.json and removed", async t => {
	await mkdir(join(scratch, "agent"), { recursive: true });
	t.after(async () => {
		await rm(modelsFile, { force: true });
		await rm(legacyImageFile, { force: true });
	});
	await writeFile(modelsFile, JSON.stringify({ providers: { keep: { models: [{ id: "m" }] } } }));
	await writeFile(legacyImageFile, JSON.stringify({ endpoint: imageEndpoint, apiKey: "legacy-key", model: "legacy-model" }));
	assert.deepEqual(await (await imageRequest()).json(), { endpoint: imageEndpoint, model: "legacy-model", size: "", hasKey: true, models: [] });
	await assert.rejects(readFile(legacyImageFile, "utf8"), /ENOENT/);
	const root = JSON.parse(await readFile(modelsFile, "utf8"));
	assert.equal(root.imageGen.model, "legacy-model");
	assert.deepEqual(root.providers, { keep: { models: [{ id: "m" }] } });
});

test("image_gen uses the latest WebUI settings for generation and editing without reloading", async t => {
	await setupImages(t);
	const { default: imageGen } = await import("../extensions/nife-image-gen.ts");
	let tool;
	imageGen({ on() {}, registerTool(definition) { tool = definition; } });
	const run = params => tool.execute("test", { prompt: "sample", ...params }, undefined, undefined, { cwd: projectDir });
	assert.match((await run()).content[0].text, /图像生成尚未配置/);
	const saved = await imageRequest({ endpoint: imageEndpoint, apiKey: "dummy-key", model: "model-b", size: "1024x1536" });
	assert.equal(saved.status, 200);
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		calls.push({ url, ...init });
		return new Response("Rejected dummy-key", { status: url.endsWith("/images/generate") ? 404 : 503 });
	});
	const generated = await run();
	const edited = await run({ mode: "edit", images: ["data:image/png;base64,iVBORw0KGgo="] });
	for (const result of [generated, edited]) {
		assert.match(result.content[0].text, /503.*Rejected/);
		assert.doesNotMatch(JSON.stringify(result), /dummy-key/);
	}
	assert.deepEqual(calls.map(c => c.url), [
		imageEndpoint + "/images/generations", "https://image.invalid/api/inference/images/generate", imageEndpoint + "/images/edits",
	]);
	for (const call of calls) assert.equal(call.headers.authorization, "Bearer dummy-key");
	const body = JSON.parse(calls[0].body);
	assert.equal(body.prompt, "sample");
	assert.equal(body.model, "model-b");
	assert.equal(body.size, "1024x1536");
	assert.equal(JSON.parse(calls[1].body).height, 1536);
	assert.equal(calls[2].body.get("model"), "model-b");
	assert.equal(calls[2].body.get("size"), "1024x1536");
});

test("image_gen saves the result locally without forwarding the key to a separate download host", async t => {
	await setupImages(t, { endpoint: imageEndpoint, apiKey: "image-secret", model: "original" });
	const { default: imageGen } = await import("../extensions/nife-image-gen.ts");
	let tool;
	imageGen({ on() {}, registerTool(definition) { tool = definition; } });
	const image = Buffer.from("iVBORw0KGgo=", "base64");
	const calls = [];
	t.mock.method(globalThis, "fetch", async (url, init) => {
		calls.push([url, new Headers(init.headers).get("authorization")]);
		if (calls.length === 1) return Response.json({ images: [{ url: "https://static.invalid/file.png" }] });
		return new Response(image);
	});
	const result = await tool.execute("test", {
		prompt: "reference", mode: "reference", images: ["data:image/png;base64,iVBORw0KGgo="], size: "512x512",
	}, undefined, undefined, { cwd: projectDir });
	assert.deepEqual(calls, [
		["https://image.invalid/api/inference/images/generate", "Bearer image-secret"],
		["https://static.invalid/file.png", null],
	]);
	assert.equal(result.details.model, "original");
	assert.equal((await readImageGen()).size, "512x512");
	assert.ok(result.details.path.startsWith(join(projectDir, ".gen", "image")));
	assert.deepEqual(await readFile(result.details.path), image);
	assert.doesNotMatch(JSON.stringify(result), /image-secret/);
});

test("turning off WebUI releases idle conversations and unused device connections", async t => {
	const bridge = globalThis.__nifeWebui;
	const close = t.mock.fn();
	bridge.remotes = new Map([["unused", { close }]]);
	const opened = await request("new", "host", { cwd: projectDir, mode: "work", private: true });
	assert.ok(bridge.workers.has((await opened.json()).sid));
	await handlers.get("webui")("off", ctx);
	assert.equal(bridge.workers.size, 0);
	assert.equal(close.mock.callCount(), 1);
	assert.equal(bridge.server.listening, false);
	assert.equal(globalThis.__nifeWebui, undefined);
});