import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	loadModelhubConfig,
	publicModelhubConfig,
	recordModelhubPull,
	resolveModelhubConfig,
	saveModelhubConfig,
} from "../extensions/config/modelhub.ts";

async function scratch(t) {
	const dir = await mkdtemp(join(tmpdir(), "nife-tests-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

test("modelhub config keeps the stored password when the field is left empty", async (t) => {
	const file = join(await scratch(t), "modelhub.json");
	await saveModelhubConfig(file, { url: "https://hub.example.com/", username: "alice", password: "secret-1" });
	const saved = await saveModelhubConfig(file, { url: "https://hub.example.com", username: "alice" });
	assert.equal(saved.password, "secret-1");
	assert.equal(saved.url, "https://hub.example.com"); // trailing slash trimmed
	const publicConfig = publicModelhubConfig(saved);
	assert.equal(publicConfig.hasPassword, true);
	assert.ok(!("password" in publicConfig), "password must never reach the page");
	const cleared = await saveModelhubConfig(file, { clearPassword: true });
	assert.equal(cleared.password, "");
});

test("modelhub config rejects non-http URLs and records pulls", async (t) => {
	const file = join(await scratch(t), "modelhub.json");
	await assert.rejects(saveModelhubConfig(file, { url: "ftp://hub.example.com" }), /http/);
	const recorded = await recordModelhubPull(file, { version: 3, sha256: "abc123" });
	assert.equal(recorded.lastVersion, 3);
	assert.equal(recorded.lastSha256, "abc123");
	assert.ok(recorded.lastPulledAt);
	const reloaded = await loadModelhubConfig(file);
	assert.equal(reloaded.lastVersion, 3);
});

test("env vars override the saved modelhub config field by field", async (t) => {
	const file = join(await scratch(t), "modelhub.json");
	const saved = await saveModelhubConfig(file, { url: "https://saved.example.com", username: "saved-user", password: "saved-pass" });
	t.after(() => {
		delete process.env.NIFE_WEBUI_MODELHUB_URL;
		delete process.env.NIFE_WEBUI_MODELHUB_USER;
		delete process.env.NIFE_WEBUI_MODELHUB_PASSWORD;
	});
	process.env.NIFE_WEBUI_MODELHUB_URL = "https://env.example.com";
	const effective = resolveModelhubConfig(saved);
	assert.equal(effective.url, "https://env.example.com");
	assert.equal(effective.username, "saved-user");
	assert.equal(effective.password, "saved-pass");
});

test("modelhub config file is written with 0600 permissions", async (t) => {
	const file = join(await scratch(t), "modelhub.json");
	await saveModelhubConfig(file, { url: "https://hub.example.com", username: "alice", password: "secret-1" });
	const { stat } = await import("node:fs/promises");
	assert.equal((await stat(file)).mode & 0o777, 0o600);
	assert.ok((await readFile(file, "utf8")).includes("secret-1"));
});
