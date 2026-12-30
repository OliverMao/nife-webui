import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	loadModelhubConfig,
	publicModelhubConfig,
	recordModelhubSync,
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
	const recorded = await recordModelhubSync(file, [
		{ doc: "models", version: 3, sha256: "abc123" },
		{ doc: "asr", version: 1, sha256: "def456" },
	]);
	assert.equal(recorded.lastSync.models.version, 3);
	assert.equal(recorded.lastSync.models.sha256, "abc123");
	assert.ok(recorded.lastSync.models.at);
	assert.equal(recorded.lastSync.asr.version, 1);
	const reloaded = await loadModelhubConfig(file);
	assert.equal(reloaded.lastSync.models.version, 3);
	assert.equal(reloaded.lastSync.asr.version, 1);
});

test("legacy single-document sync fields migrate into lastSync", async (t) => {
	const file = join(await scratch(t), "modelhub.json");
	await writeFile(file, JSON.stringify({ url: "https://hub.example.com", username: "alice", password: "secret", lastVersion: 7, lastSha256: "old", lastPulledAt: "2026-01-01T00:00:00.000Z" }));
	const loaded = await loadModelhubConfig(file);
	assert.deepEqual(loaded.lastSync.models, { version: 7, sha256: "old", at: "2026-01-01T00:00:00.000Z" });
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

async function checkPrivate(file) {
	if (process.platform !== "win32") {
		assert.equal((await stat(file)).mode & 0o777, 0o600);
		return;
	}
	// stat.mode cannot report who can read a Windows file. Inspect the final
	// file independently of the writer, after the atomic rename.
	const check = `
		$ErrorActionPreference = 'Stop'
		$acl = [IO.File]::GetAccessControl($env:TEST_CONFIG)
		$rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
		if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1) { throw 'Inherited or extra permissions' }
		if ($rules[0].IdentityReference -ne [Security.Principal.WindowsIdentity]::GetCurrent().User) { throw 'Wrong user' }
		if ($rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl') { throw 'Wrong rights' }
	`;
	execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", check], {
		windowsHide: true, encoding: "utf8", env: { ...process.env, TEST_CONFIG: file },
	});
}

test("modelhub config is private on save and sync (0600 or current user DACL)", async (t) => {
	const file = join(await scratch(t), "模型 [test] 'config'.json");
	await writeFile(file, "{}", { mode: 0o644 });
	const password = "中文-1$()'&";
	await saveModelhubConfig(file, { url: "https://hub.example.com", username: "alice", password });
	await checkPrivate(file);
	await recordModelhubSync(file, [{ doc: "models", version: 1, sha256: "test" }]);
	await checkPrivate(file);
	assert.equal(JSON.parse(await readFile(file, "utf8")).password, password);
});
