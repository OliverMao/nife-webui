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

import test, { after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks, createRequire } from "node:module";
import { mkdtemp, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// `typebox` is nife's dependency, invisible to this repo's strict node_modules layout: resolve it
// from inside nife's own install. (The package is ESM-only, so the entry comes from import.meta.)
let nifeEntryUrl;
let typeboxUrl;
try {
	nifeEntryUrl = import.meta.resolve("nife-coding-agent");
	typeboxUrl = pathToFileURL(createRequire(fileURLToPath(nifeEntryUrl)).resolve("typebox")).href;
} catch {
	nifeEntryUrl = undefined;
	typeboxUrl = undefined;
}

const scratch = await mkdtemp(join(tmpdir(), "nife-webui-private-"));
after(async () => {
	const bridge = globalThis.__nifeWebui;
	try {
		bridge?.server.close();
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
const nifeShimUrl = nifeEntryUrl ? pathToFileURL(nifeShimPath).href : undefined;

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

let webui;
let loadFailure;
try {
	webui = (await import("../extensions/webui.ts")).default;
} catch (error) {
	loadFailure = error;
	webui = undefined;
}
const skipReason = loadFailure
	? `webui.ts did not load (${String(loadFailure.message).split("\n")[0]}); run with --experimental-transform-types`
	: false;

const projectDir = join(scratch, "project");

function mockBridge() {
	const handlers = new Map();
	const api = {
		on(name, handler) {
			handlers.set(name, handler);
		},
		registerCommand() {},
		getActiveTools: () => [],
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

test("private mode: click creates the conversation at once, on disk nothing", { skip: skipReason }, async (t) => {
	const { handlers, ctx } = mockBridge();
	await handlers.get("session_start")({ reason: "startup" }, ctx);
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

	// The mode is Work-only: asking for privacy elsewhere is an error, not a quiet downgrade.
	const rejected = await call("POST", "new", { cwd: projectDir, mode: "chat", private: true });
	assert.equal(rejected.status, 400);
	t.diagnostic?.("private flow verified");
});

test("a normal new session still writes its file", { skip: skipReason }, async () => {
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