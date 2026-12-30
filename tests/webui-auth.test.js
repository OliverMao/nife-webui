// The access-password flow: first-start question, clean URL, login gate, cookie, lockout, and the
// token fallback after "/webui pass off". Run with: node --experimental-transform-types --test tests/webui-auth.test.js

import test, { after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks, createRequire } from "node:module";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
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

const scratch = await mkdtemp(join(tmpdir(), "nife-webui-auth-"));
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
		if (specifier === "node:child_process" && context.parentURL !== shimUrl) return { url: shimUrl, shortCircuit: true };
		if (specifier === "nife-coding-agent" && nifeShimUrl && context.parentURL !== nifeShimUrl) {
			return { url: nifeShimUrl, shortCircuit: true };
		}
		if (specifier === "typebox" && typeboxUrl) return { url: typeboxUrl, shortCircuit: true };
		return nextResolve(specifier, context);
	},
});

process.env.NIFE_CODING_AGENT_DIR = join(scratch, "agent");
delete process.env.NIFE_WEBUI;

const { default: webui } = await import("../extensions/webui.ts");

const notes = [];
/** What the next terminal password prompt answers; empty means "leave it empty". */
let nextInput = "";
const prompts = [];

const handlers = new Map();
const api = {
	on() {},
	registerCommand(name, definition) { handlers.set(name, definition.handler); },
	getActiveTools: () => [],
	getAllTools: () => [],
	setActiveTools() {},
	getSessionName: () => undefined,
	setSessionName() {},
	sendUserMessage() {},
};
const projectDir = join(scratch, "project");
const sessionManager = {
	getSessionFile: () => undefined,
	getSessionDir: () => join(scratch, "agent", "sessions"),
	getEntries: () => [],
	getBranch: () => [],
	getSessionId: () => "auth-under-test",
	getCwd: () => projectDir,
	getSessionName: () => undefined,
};
const ctx = {
	sessionManager,
	cwd: projectDir,
	mode: "tui",
	isIdle: () => true,
	ui: {
		notify(message) { notes.push(String(message)); },
		confirm: async () => true,
		select: async () => "",
		input: async (title, placeholder) => { prompts.push({ title, placeholder }); return nextInput; },
		editor: async () => "",
	},
	modelRegistry: { getAvailable: () => [], find: () => undefined },
	scopedModels: [],
	model: undefined,
	thinkingLevel: "off",
	getContextUsage: () => null,
	compact() {},
};

webui(api);
const run = (args) => handlers.get("webui")(args, ctx);
const bridge = () => globalThis.__nifeWebui;
const url = (path) => `http://127.0.0.1:${bridge().port}${path}`;
const lastUrl = () => notes.findLast((note) => note.startsWith("webui: http://"))?.slice("webui: ".length) ?? "";

const PASSWORD = "correct-horse-battery";

test("first start asks for a password in the terminal and the URL stays clean", async () => {
	nextInput = PASSWORD;
	await run("");
	assert.equal(prompts.length, 1, "the terminal should have asked once");
	assert.match(prompts[0].title, /密码/);
	const printed = lastUrl();
	assert.ok(printed.startsWith("http://127.0.0.1:"), printed);
	assert.ok(!printed.includes("?t="), `the URL must carry no token: ${printed}`);
	assert.ok(bridge().password, "the bridge should be in password mode");
});

test("the page is a login gate, and every API call waits behind it", async () => {
	const page = await fetch(url("/"));
	assert.equal(page.status, 200);
	const html = await page.text();
	assert.match(html, /type="password"/, "the gate should offer a password field");
	assert.match(html, /class="il-loader"[^>]*data-variant="orbit"/, "login must embed its loader before assets are accessible");
	assert.match(html, /@keyframes il-turn/, "the inline animation should work without the app stylesheet");
	assert.ok(!html.includes(`id="app"`), "the app shell must not load before the gate");

	assert.equal((await fetch(url("/api/state?sid=host"))).status, 401);
	const ping = await (await fetch(url("/api/ping"))).json();
	assert.equal(ping.auth, "password");
	assert.equal(ping.session, false, "the probe must say whether this browser holds a live session");
	// the gate re-checks the probe so a login made in another window walks it into the app
	assert.match(html, /api\/ping/, "the gate should re-check whether the session is already live");
});

test("the password logs in once and the cookie carries it from there", async () => {
	const wrong = await fetch(url("/api/login"), { method: "POST", body: JSON.stringify({ password: "nope" }) });
	assert.equal(wrong.status, 401);

	const ok = await fetch(url("/api/login"), { method: "POST", body: JSON.stringify({ password: PASSWORD }) });
	assert.equal(ok.status, 200);
	const setCookie = ok.headers.get("set-cookie") ?? "";
	// a fresh random session id per login, never anything derived from the password
	assert.match(setCookie, /^nife_webui=[0-9a-f]{48};/);
	assert.match(setCookie, /HttpOnly/);
	assert.match(setCookie, /SameSite=Strict/);
	assert.match(setCookie, /Max-Age=\d+/);
	const cookie = setCookie.split(";")[0];

	// the same cookie now opens the shell and the API - no credential anywhere in the URL
	const shell = await fetch(url("/"), { headers: { cookie } });
	assert.ok((await shell.text()).includes(`id="app"`), "the app shell should load after login");
	const state = await fetch(url("/api/state?sid=host"), { headers: { cookie } });
	assert.equal(state.status, 200);
	// the page reads the mode from the snapshot to decide whether "log out" exists at all
	assert.equal((await state.json()).auth, "password");

	// a second browser logs in too: two sessions, two ids
	const again = await fetch(url("/api/login"), { method: "POST", body: JSON.stringify({ password: PASSWORD }) });
	const second = (again.headers.get("set-cookie") ?? "").split(";")[0];
	assert.ok(second && second !== cookie, "each login issues its own session");

	// logging one out retires that session for good - and only that one
	const out = await fetch(url("/api/logout"), { method: "POST", headers: { cookie } });
	assert.equal(out.status, 200);
	assert.match(out.headers.get("set-cookie") ?? "", /nife_webui=;/);
	assert.match(out.headers.get("set-cookie") ?? "", /Max-Age=0/);
	assert.equal((await fetch(url("/api/state?sid=host"), { headers: { cookie } })).status, 401);
	assert.equal((await fetch(url("/api/state?sid=host"), { headers: { cookie: second } })).status, 200);
	assert.ok((await (await fetch(url("/"), { headers: { cookie } })).text()).includes(`type="password"`), "the gate should be back");
});

test("the shared login file is the only truth: logins merge, retires land at once", async () => {
	const loginsPath = join(scratch, "webui", "logins.json");
	const ok = await fetch(url("/api/login"), { method: "POST", body: JSON.stringify({ password: PASSWORD }) });
	assert.equal(ok.status, 200);
	const mine = (ok.headers.get("set-cookie") ?? "").split(";")[0].split("=")[1];

	// Another bridge process records its own session in the shared file meanwhile.
	const foreign = "f00".repeat(16);
	const current = JSON.parse(await readFile(loginsPath, "utf8"));
	current.sessions.push({ id: foreign, at: Date.now() });
	await writeFile(loginsPath, JSON.stringify(current));

	// This bridge logs in again: the merge must keep what the other process recorded - writing the
	// whole in-memory map over the file is what used to retire every other window's login.
	const again = await fetch(url("/api/login"), { method: "POST", body: JSON.stringify({ password: PASSWORD }) });
	assert.equal(again.status, 200);
	const ids = JSON.parse(await readFile(loginsPath, "utf8")).sessions.map((s) => s.id);
	assert.ok(ids.includes(foreign), "a login here must not retire a session another bridge recorded");
	assert.ok(ids.includes(mine), "and not this bridge's own earlier session either");

	// A session that exists only in the file is accepted here - every bridge reads the same truth.
	assert.equal((await fetch(url("/api/state?sid=host"), { headers: { cookie: `nife_webui=${foreign}` } })).status, 200);

	// ...and one retired by another process is rejected here at once: no stale cache to revive it.
	const pruned = JSON.parse(await readFile(loginsPath, "utf8"));
	pruned.sessions = pruned.sessions.filter((s) => s.id !== foreign);
	await writeFile(loginsPath, JSON.stringify(pruned));
	assert.equal((await fetch(url("/api/state?sid=host"), { headers: { cookie: `nife_webui=${foreign}` } })).status, 401);
});

test("repeated wrong passwords lock the door for a minute", async () => {
	for (let attempt = 0; attempt < 5; attempt += 1) {
		assert.equal((await fetch(url("/api/login"), { method: "POST", body: JSON.stringify({ password: "x" }) })).status, 401);
	}
	assert.equal((await fetch(url("/api/login"), { method: "POST", body: JSON.stringify({ password: PASSWORD }) })).status, 429);
});

test("/webui pass off removes the password and the bridge falls back to the token link", async () => {
	await run("pass off");
	const printed = lastUrl();
	assert.match(printed, /\?t=[0-9a-f]+$/, `token mode should print a token link: ${printed}`);
	assert.ok(!bridge().password, "password mode should be gone");

	// without a password the shell loads directly, and the API answers to the link token
	const shell = await fetch(url("/"));
	assert.ok((await shell.text()).includes(`id="app"`));
	const token = new URL(printed).searchParams.get("t");
	assert.equal((await fetch(url("/api/state?sid=host"))).status, 401);
	const state = await fetch(url(`/api/state?sid=host&t=${token}`));
	assert.equal(state.status, 200);
	// token mode: no login exists, so the page hides "log out"
	assert.equal((await state.json()).auth, "token");
});

test("/webui pass with no argument only reports the status", async () => {
	notes.length = 0;
	await run("pass");
	assert.ok(notes.some((note) => note.includes("未设置访问密码")), JSON.stringify(notes));
	await run(`pass ${PASSWORD}`);
	assert.ok(bridge().password, "setting a password restarts the bridge into password mode");
	notes.length = 0;
	await run("pass");
	assert.ok(notes.some((note) => note.includes("已设置")), JSON.stringify(notes));
	await run("pass off");
});