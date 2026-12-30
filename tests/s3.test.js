import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdtemp, rm, utimes, readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	DEFAULT_S3_CONFIG,
	generateS3Keys,
	handleS3Request,
	listS3Buckets,
	normalizeS3ConfigInput,
	parseS3ConfigRecord,
	pruneS3Store,
	putObjectToUpstream,
	putS3Bytes,
	resolveS3Credentials,
	resolveS3Limits,
	resolveUpstream,
	s3ObjectUrl,
	s3PublicConfig,
	s3RequestShape,
} from "../extensions/files/s3.ts";

const ACCESS_KEY = "TESTACCESSKEY12345";
const SECRET_KEY = "test-secret-wJalrXUtnFEMI";

function testS3Config(overrides = {}) {
	return { enabled: true, accessKey: ACCESS_KEY, secretKey: SECRET_KEY, ttlDays: 7, maxMb: 256, modelUrls: false, ...overrides };
}

async function scratch(t) {
	const dir = await mkdtemp(join(tmpdir(), "nife-s3-tests-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

/** Point the store (and the agent dir it hangs off) at a scratch directory. */
function useAgentDir(t, dir) {
	const previous = process.env.NIFE_CODING_AGENT_DIR;
	t.after(() => {
		if (previous === undefined) delete process.env.NIFE_CODING_AGENT_DIR;
		else process.env.NIFE_CODING_AGENT_DIR = previous;
	});
	process.env.NIFE_CODING_AGENT_DIR = join(dir, "agent");
}

/** Set an env var for one test; the restore hook deletes it again unless it had a value. */
function useEnv(t, name, value) {
	const previous = process.env[name];
	t.after(() => {
		if (previous === undefined) delete process.env[name];
		else process.env[name] = previous;
	});
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

async function s3Server(t, token = "testtoken", s3Config = testS3Config()) {
	const host = { port: 0, token, publicUrls: new Map(), s3Config };
	const server = createServer(async (req, res) => {
		const url = new URL((req.url ?? "/").replace(/^\/+/, "/"), `http://127.0.0.1:${host.port}`);
		const shape = s3RequestShape(req.method ?? "", url.pathname);
		if (!shape) {
			res.writeHead(404, { "content-type": "text/plain" });
			return res.end("not an s3 path");
		}
		await handleS3Request(host, req, res, url, shape);
	});
	t.after(async () => {
		server.closeAllConnections?.();
		await new Promise((resolve) => server.close(resolve));
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	host.port = server.address().port;
	return { host, base: `http://127.0.0.1:${host.port}` };
}

/* ---------------------------------------------- an independent SigV4 signer (test-side) */

function rfc3986(value) {
	return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function sha256Hex(value) {
	return createHash("sha256").update(value).digest("hex");
}

function hmacKey(key, value) {
	return createHmac("sha256", key).update(value, "utf8").digest();
}

function signingKey(secret, dateStamp, region, service) {
	let key = hmacKey(`AWS4${secret}`, dateStamp);
	key = hmacKey(key, region);
	key = hmacKey(key, service);
	return hmacKey(key, "aws4_request");
}

/**
 * Signs a request the way the AWS spec describes, independently of the module's verifier.
 * `payloadHash` overrides the body hash (presigned requests sign with UNSIGNED-PAYLOAD).
 */
function signRequest({ method, path, queryPairs = [], headers, body = "", accessKey, secretKey, region = "us-east-1", service = "s3", amzDate: amzDateParam, payloadHash }) {
	// the signed timestamp is the one the request actually carries
	const amzDate = amzDateParam ?? headers["x-amz-date"] ?? headers["X-Amz-Date"];
	const names = Object.keys(headers).map((name) => name.toLowerCase()).sort();
	const canonicalHeaders = names.map((name) => {
		const original = Object.keys(headers).find((key) => key.toLowerCase() === name);
		return `${name}:${String(headers[original]).trim().replace(/\s+/g, " ")}\n`;
	}).join("");
	const query = queryPairs
		.map(([name, value]) => [rfc3986(name), rfc3986(value)])
		.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)))
		.map(([name, value]) => `${name}=${value}`)
		.join("&");
	const canonicalRequest = [
		method,
		path,
		query,
		canonicalHeaders,
		names.join(";"),
		payloadHash ?? sha256Hex(body),
	].join("\n");
	const dateStamp = amzDate.slice(0, 8);
	const scope = `${dateStamp}/${region}/${service}/aws4_request`;
	const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
	const signature = createHmac("sha256", signingKey(secretKey, dateStamp, region, service)).update(stringToSign, "utf8").digest("hex");
	return {
		authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
		signature,
	};
}

function nowAmzDate(offsetMs = 0) {
	return new Date(Date.now() + offsetMs).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function signedHeadersFor(hostHeader, amzDate, body = "") {
	return { host: hostHeader, "x-amz-date": amzDate, "x-amz-content-sha256": sha256Hex(body) };
}

function flipFirstHex(signature) {
	return (signature[0] === "a" ? "b" : "a") + signature.slice(1);
}

/* ---------------------------------------------- tests */

test("S3 shape detection keeps app paths and reserves bucket names", async (t) => {
	const dir = await scratch(t);
	useAgentDir(t, dir);
	const { mkdir } = await import("node:fs/promises");
	await mkdir(join(dir, "webui", "s3", "voices"), { recursive: true });
	assert.deepEqual(s3RequestShape("PUT", "/voices/ref.wav"), { bucket: "voices", key: "ref.wav" });
	// a GET only addresses the store once the bucket exists on disk
	assert.deepEqual(s3RequestShape("GET", "/voices"), { bucket: "voices", key: "" });
	assert.equal(s3RequestShape("GET", "/nosuchbucket"), null);
	assert.equal(s3RequestShape("GET", "/"), null);
	// app-owned first segments are never buckets, even when they look like one
	assert.equal(s3RequestShape("PUT", "/api/thing"), null);
	assert.equal(s3RequestShape("GET", "/assets/app.js"), null);
	assert.equal(s3RequestShape("PUT", "/index.html"), null);
	// invalid bucket syntax stays out of the store
	assert.equal(s3RequestShape("PUT", "/Voices/ref.wav"), null);
	assert.equal(s3RequestShape("PUT", "/ab"), null);
	assert.equal(s3RequestShape("PUT", "/a..b/c"), null);
});

test("S3 config records parse leniently and merge strictly", () => {
	// unreadable records fall back to the defaults: store always on, sane limits, base64 by default
	assert.deepEqual(parseS3ConfigRecord(undefined), { enabled: true, accessKey: "", secretKey: "", ttlDays: 7, maxMb: 256, modelUrls: false });
	assert.deepEqual(parseS3ConfigRecord("nonsense"), { enabled: true, accessKey: "", secretKey: "", ttlDays: 7, maxMb: 256, modelUrls: false });
	const parsed = parseS3ConfigRecord({ enabled: false, accessKey: " AK ", secretKey: " s ", ttlDays: "30", maxMb: 1.9 });
	assert.deepEqual(parsed, { enabled: true, accessKey: "AK", secretKey: "s", ttlDays: 30, maxMb: 1, modelUrls: false });
	assert.equal(parseS3ConfigRecord({ enabled: "yes" }).enabled, true);
	// the URL switch needs a strict true; anything else keeps the base64 default
	assert.equal(parseS3ConfigRecord({ modelUrls: true }).modelUrls, true);
	assert.equal(parseS3ConfigRecord({ modelUrls: "yes" }).modelUrls, false);
	assert.equal(parseS3ConfigRecord({ modelUrls: 1 }).modelUrls, false);

	// the settings payload merges over the current config and rejects bad fields
	const current = testS3Config();
	assert.deepEqual(normalizeS3ConfigInput({ enabled: false }, current), { ...current, enabled: true });
	assert.deepEqual(normalizeS3ConfigInput({ enabled: "yes" }, current), { ...current, enabled: true });
	assert.deepEqual(normalizeS3ConfigInput({ ttlDays: 0, maxMb: 512, accessKey: "", secretKey: "new" }, current),
		{ ...current, ttlDays: 0, maxMb: 512, accessKey: "", secretKey: "new" });
	assert.throws(() => normalizeS3ConfigInput({ ttlDays: -1 }, current), /ttlDays must be an integer/);
	assert.throws(() => normalizeS3ConfigInput({ maxMb: 0 }, current), /maxMb must be an integer/);
	assert.throws(() => normalizeS3ConfigInput({ secretKey: 42 }, current), /secretKey must be a string/);
	// the modelUrls switch merges as a strict boolean and defaults to off
	assert.equal(normalizeS3ConfigInput({}, current).modelUrls, false);
	assert.equal(normalizeS3ConfigInput({ modelUrls: true }, current).modelUrls, true);
	assert.equal(normalizeS3ConfigInput({ modelUrls: false }, { ...current, modelUrls: true }).modelUrls, false);
	assert.throws(() => normalizeS3ConfigInput({ modelUrls: "yes" }, current), /modelUrls must be a boolean/);
});

test("S3 credentials prefer the env pair and limits follow env overrides", () => {
	const config = testS3Config();
	assert.deepEqual(resolveS3Credentials(config), { accessKey: ACCESS_KEY, secretKey: SECRET_KEY, source: "config" });
	assert.deepEqual(resolveS3Credentials({ ...config, accessKey: "", secretKey: "" }),
		{ accessKey: "", secretKey: "", source: "config" });
	const keys = generateS3Keys();
	assert.ok(keys.accessKey.startsWith("NIFE"));
	assert.ok(keys.secretKey.length >= 30);
	assert.notDeepEqual(generateS3Keys(), keys);
	// limits: config drives, env overrides per call
	assert.deepEqual(resolveS3Limits(config), { maxBytes: 256 * 1024 * 1024, ttlDays: 7 });
	const previousMb = process.env.NIFE_WEBUI_S3_MAX_MB;
	const previousDays = process.env.NIFE_WEBUI_S3_TTL_DAYS;
	try {
		process.env.NIFE_WEBUI_S3_MAX_MB = "10";
		process.env.NIFE_WEBUI_S3_TTL_DAYS = "0";
		assert.deepEqual(resolveS3Limits(config), { maxBytes: 10 * 1024 * 1024, ttlDays: 0 });
	}
	finally {
		if (previousMb === undefined) delete process.env.NIFE_WEBUI_S3_MAX_MB;
		else process.env.NIFE_WEBUI_S3_MAX_MB = previousMb;
		if (previousDays === undefined) delete process.env.NIFE_WEBUI_S3_TTL_DAYS;
		else process.env.NIFE_WEBUI_S3_TTL_DAYS = previousDays;
	}
});

test("S3 upstream config parses and merges", () => {
	const parsed = parseS3ConfigRecord({
		enabled: true,
		upstream: { endpoint: " https://s3.example.test ", bucket: "nife", accessKey: "AK", secretKey: "SK", publicBase: "" },
	});
	assert.deepEqual(parsed.upstream, { endpoint: "https://s3.example.test", bucket: "nife", region: "us-east-1", accessKey: "AK", secretKey: "SK" });
	assert.equal(parseS3ConfigRecord({}).upstream, undefined);
	// resolveUpstream needs the full picture
	assert.equal(resolveUpstream({ ...DEFAULT_S3_CONFIG, upstream: parsed.upstream })?.endpoint, "https://s3.example.test");
	assert.equal(resolveUpstream({ ...DEFAULT_S3_CONFIG, upstream: { ...parsed.upstream, secretKey: "" } }), null);
	// merge: a blank secret keeps the stored one; a cleared endpoint disables the upstream
	const current = { ...DEFAULT_S3_CONFIG, enabled: true, upstream: parsed.upstream };
	const kept = normalizeS3ConfigInput({ upstream: { endpoint: "https://s3.example.test", bucket: "nife", region: "us-east-1", accessKey: "AK", secretKey: "", publicBase: "https://cdn.test" } }, current);
	assert.equal(kept.upstream?.secretKey, "SK");
	assert.equal(kept.upstream?.publicBase, "https://cdn.test");
	assert.equal(normalizeS3ConfigInput({ upstream: { endpoint: "", bucket: "", accessKey: "", secretKey: "" } }, current).upstream, undefined);
	assert.equal(normalizeS3ConfigInput({ upstream: null }, current).upstream, undefined);
	assert.throws(() => normalizeS3ConfigInput({ upstream: 42 }, current), /upstream must be an object/);
	assert.throws(() => normalizeS3ConfigInput({ upstream: { secretKey: 42 } }, current), /upstream\.secretKey must be a string/);
});

test("S3 upstream signs PutObject and returns public URLs", async (t) => {
	const dir = await scratch(t);
	useAgentDir(t, dir);
	const previousFetch = globalThis.fetch;
	t.after(() => {
		globalThis.fetch = previousFetch;
	});
	const seen = [];
	globalThis.fetch = async (url, init) => {
		seen.push({ url: String(url), init });
		return { ok: true, status: 200, headers: { get: () => null }, text: async () => "" };
	};
	const up = { endpoint: "https://s3.example.test", bucket: "nife", region: "us-east-1", accessKey: ACCESS_KEY, secretKey: SECRET_KEY };
	const body = Buffer.from("RIFF-upstream");
	const url = await putObjectToUpstream(up, "my voice.wav", body);
	assert.equal(url, "https://s3.example.test/nife/my%20voice.wav");
	assert.equal(seen[0].url, "https://s3.example.test/nife/my%20voice.wav");
	const headers = seen[0].init.headers;
	assert.equal(headers["content-type"], "audio/wav");
	// the signature matches an independent signer running the same (probe-proven) algorithm
	const expected = signRequest({
		method: "PUT", path: "/nife/my%20voice.wav",
		headers: {
			host: "s3.example.test",
			"x-amz-content-sha256": createHash("sha256").update(body).digest("hex"),
			"x-amz-date": headers["x-amz-date"],
		},
		body, accessKey: ACCESS_KEY, secretKey: SECRET_KEY,
	}).authorization;
	assert.equal(headers.Authorization, expected);
	// publicBase overrides the derived download prefix
	const withBase = await putObjectToUpstream({ ...up, publicBase: "https://cdn.example.test/files" }, "a.wav", body);
	assert.equal(withBase, "https://cdn.example.test/files/a.wav");
	// failures surface with the status and the body snippet
	globalThis.fetch = async () => ({ ok: false, status: 403, headers: { get: () => null }, text: async () => "SignatureDoesNotMatch" });
	await assert.rejects(putObjectToUpstream(up, "a.wav", body), /upstream S3 upload failed \(403\): SignatureDoesNotMatch/);
});

test("S3 put/get round-trip with SigV4, public read, range, head and delete", async (t) => {
	const dir = await scratch(t);
	useAgentDir(t, dir);
	const { base } = await s3Server(t);
	const hostHeader = `127.0.0.1:${new URL(base).port}`;

	// anonymous writes are refused before anything else
	assert.equal((await fetch(`${base}/novelists/ref.wav`, { method: "PUT", body: "x" })).status, 403);
	// an object PUT into a missing bucket is NoSuchBucket once authenticated
	const missingBody = "x";
	const missingHeaders = signedHeadersFor(hostHeader, nowAmzDate(), missingBody);
	const missingBucket = await fetch(`${base}/novelists/ref.wav`, {
		method: "PUT",
		headers: { ...missingHeaders, Authorization: signRequest({ method: "PUT", path: "/novelists/ref.wav", headers: missingHeaders, body: missingBody, accessKey: ACCESS_KEY, secretKey: SECRET_KEY }).authorization },
		body: missingBody,
	});
	assert.equal(missingBucket.status, 404);
	assert.match(await missingBucket.text(), /NoSuchBucket/);

	const bucketHeaders = signedHeadersFor(hostHeader, nowAmzDate());
	const created = await fetch(`${base}/novelists`, {
		method: "PUT",
		headers: { ...bucketHeaders, Authorization: signRequest({ method: "PUT", path: "/novelists", headers: bucketHeaders, accessKey: ACCESS_KEY, secretKey: SECRET_KEY }).authorization },
	});
	assert.equal(created.status, 200);
	assert.equal(created.headers.get("location"), "/novelists/");

	const body = "RIFF-wav-bytes-for-the-model";
	const amzDate = nowAmzDate();
	const headers = signedHeadersFor(hostHeader, amzDate, body);
	const signed = signRequest({ method: "PUT", path: "/novelists/ref.wav", headers, body, accessKey: ACCESS_KEY, secretKey: SECRET_KEY });
	const put = await fetch(`${base}/novelists/ref.wav`, { method: "PUT", headers: { ...headers, Authorization: signed.authorization }, body });
	assert.equal(put.status, 200);
	const etag = put.headers.get("etag");
	assert.match(etag ?? "", /^"[a-f0-9]{32}"$/);
	assert.equal(etag?.slice(1, -1), createHash("md5").update(body).digest("hex"));
	const answer = await put.json();
	assert.equal(answer.bucket, "novelists");
	assert.equal(answer.key, "ref.wav");
	assert.equal(answer.url, `${base}/novelists/ref.wav`);
	assert.equal(await readFile(join(dir, "webui", "s3", "novelists", "ref.wav"), "utf8"), body);

	// object reads are public: the model fetches by bare URL, no credentials
	const got = await fetch(`${base}/novelists/ref.wav`);
	assert.equal(got.status, 200);
	assert.equal(await got.text(), body);
	assert.equal(got.headers.get("content-type"), "audio/wav");
	assert.equal(got.headers.get("etag"), etag);

	// single ranges come back as 206 with the right slice
	const ranged = await fetch(`${base}/novelists/ref.wav`, { headers: { range: "bytes=5-9" } });
	assert.equal(ranged.status, 206);
	assert.equal(ranged.headers.get("content-range"), `bytes 5-9/${body.length}`);
	assert.equal(await ranged.text(), body.slice(5, 10));

	// head matches without a body
	const head = await fetch(`${base}/novelists/ref.wav`, { method: "HEAD" });
	assert.equal(head.status, 200);
	assert.equal(head.headers.get("content-length"), String(body.length));
	assert.equal(await head.text(), "");

	// delete (bridge token) removes object and sidecar
	const removed = await fetch(`${base}/novelists/ref.wav?t=testtoken`, { method: "DELETE" });
	assert.equal(removed.status, 204);
	assert.equal((await fetch(`${base}/novelists/ref.wav`)).status, 404);
	assert.match(await (await fetch(`${base}/novelists/ref.wav`)).text(), /NoSuchKey/);
	assert.deepEqual(await readdir(join(dir, "webui", "s3", "novelists")), []);
});

test("S3 write auth: wrong secret, wrong key, skew, tampering, env pair and the bridge token", async (t) => {
	const dir = await scratch(t);
	useAgentDir(t, dir);
	const { base } = await s3Server(t, "bridgetoken");
	const hostHeader = `127.0.0.1:${new URL(base).port}`;
	const amzDate = nowAmzDate();
	const bucketHeaders = signedHeadersFor(hostHeader, amzDate);
	await fetch(`${base}/docs`, {
		method: "PUT",
		headers: { ...bucketHeaders, Authorization: signRequest({ method: "PUT", path: "/docs", headers: bucketHeaders, accessKey: ACCESS_KEY, secretKey: SECRET_KEY }).authorization },
	});

	const putWith = async ({ amz = nowAmzDate(), secret = SECRET_KEY, access = ACCESS_KEY, path = "/docs/note.txt", body = "hello", mutate } = {}) => {
		const headers = signedHeadersFor(hostHeader, amz, body);
		const signed = signRequest({ method: "PUT", path, headers, body, accessKey: access, secretKey: secret });
		const authorization = mutate ? mutate(signed.authorization, signed.signature) : signed.authorization;
		return fetch(`${base}${path}`, { method: "PUT", headers: { ...headers, Authorization: authorization }, body });
	};

	// the bridge token is accepted as the fallback credential
	const viaToken = await fetch(`${base}/docs/token.txt?t=bridgetoken`, { method: "PUT", body: "tok" });
	assert.equal(viaToken.status, 200);
	// wrong secret
	const wrongSecret = await putWith({ secret: "wrong-secret" });
	assert.equal(wrongSecret.status, 403);
	assert.match(await wrongSecret.text(), /SignatureDoesNotMatch/);
	// wrong access key
	const wrongKey = await putWith({ access: "OTHERACCESSKEY000" });
	assert.equal(wrongKey.status, 403);
	assert.match(await wrongKey.text(), /InvalidAccessKeyId/);
	// stale clock
	const skewed = await putWith({ amz: nowAmzDate(-2 * 3600_000) });
	assert.equal(skewed.status, 403);
	assert.match(await skewed.text(), /RequestTimeTooSkewed/);
	// one flipped signature bit
	const tampered = await putWith({ path: "/docs/tamper.txt", mutate: (authorization, signature) => authorization.replace(signature, flipFirstHex(signature)) });
	assert.equal(tampered.status, 403);
	assert.match(await tampered.text(), /SignatureDoesNotMatch/);
	// a valid signature still lands the object
	assert.equal((await putWith()).status, 200);
	assert.equal(await readFile(join(dir, "webui", "s3", "docs", "note.txt"), "utf8"), "hello");
	// the env pair overrides the configured one
	useEnv(t, "NIFE_WEBUI_S3_ACCESS_KEY", "ENVAUTHKEY0000000");
	useEnv(t, "NIFE_WEBUI_S3_SECRET_KEY", "env-secret-override");
	const envHeaders = signedHeadersFor(hostHeader, nowAmzDate(), "env");
	const viaEnv = await fetch(`${base}/docs/env.txt`, {
		method: "PUT",
		headers: { ...envHeaders, Authorization: signRequest({ method: "PUT", path: "/docs/env.txt", headers: envHeaders, body: "env", accessKey: "ENVAUTHKEY0000000", secretKey: "env-secret-override" }).authorization },
		body: "env",
	});
	assert.equal(viaEnv.status, 200);
	// with the env pair in force, the configured keys no longer sign
	const staleConfigKeys = await putWith({ path: "/docs/stale.txt" });
	assert.equal(staleConfigKeys.status, 403);
});

test("S3 presigned writes verify and expire", async (t) => {
	const dir = await scratch(t);
	useAgentDir(t, dir);
	const { base } = await s3Server(t);
	const hostHeader = `127.0.0.1:${new URL(base).port}`;
	const bucketAmz = nowAmzDate();
	const bucketHeaders = signedHeadersFor(hostHeader, bucketAmz);
	await fetch(`${base}/links`, {
		method: "PUT",
		headers: { ...bucketHeaders, Authorization: signRequest({ method: "PUT", path: "/links", headers: bucketHeaders, accessKey: ACCESS_KEY, secretKey: SECRET_KEY }).authorization },
	});

	const presign = (path, { amz = nowAmzDate(), expires = "3600", tamper = false } = {}) => {
		const pairs = [
			["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
			["X-Amz-Credential", `${ACCESS_KEY}/${amz.slice(0, 8)}/us-east-1/s3/aws4_request`],
			["X-Amz-Date", amz],
			["X-Amz-Expires", expires],
			["X-Amz-SignedHeaders", "host"],
		];
		// presigned canonical requests sign with the UNSIGNED-PAYLOAD placeholder
		const signed = signRequest({
			method: "PUT", path, queryPairs: pairs,
			headers: { host: hostHeader },
			accessKey: ACCESS_KEY, secretKey: SECRET_KEY, amzDate: amz,
			payloadHash: "UNSIGNED-PAYLOAD",
		});
		const signature = tamper ? flipFirstHex(signed.signature) : signed.signature;
		const query = pairs.map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("&");
		return `${base}${path}?${query}&X-Amz-Signature=${signature}`;
	};

	const ok = await fetch(presign("/links/page.md"), { method: "PUT", body: "# presigned" });
	assert.equal(ok.status, 200);
	assert.equal(await readFile(join(dir, "webui", "s3", "links", "page.md"), "utf8"), "# presigned");
	const bad = await fetch(presign("/links/bad.md", { tamper: true }), { method: "PUT", body: "x" });
	assert.equal(bad.status, 403);
	assert.match(await bad.text(), /SignatureDoesNotMatch/);
	// signed ten minutes ago for sixty seconds: past its expiry, inside the clock skew window
	const expired = await fetch(presign("/links/old.md", { amz: nowAmzDate(-10 * 60_000), expires: "60" }), { method: "PUT", body: "x" });
	assert.equal(expired.status, 403);
	assert.match(await expired.text(), /request has expired/);
});

test("S3 listing, bucket lifecycle and traversal safety", async (t) => {
	const dir = await scratch(t);
	useAgentDir(t, dir);
	const { base } = await s3Server(t, "t0ken");
	const q = "?t=t0ken";
	// a GET on a missing bucket is not the store (the app keeps its 404)
	assert.equal((await fetch(`${base}/fresh`)).status, 404);
	// bucket lifecycle
	assert.equal((await fetch(`${base}/library${q}`, { method: "PUT" })).status, 200);
	for (const [key, body] of [["a/one.txt", "one"], ["a/two.txt", "two"], ["b/three.txt", "three"]]) {
		const put = await fetch(`${base}/library/${key}${q}`, { method: "PUT", body });
		assert.equal(put.status, 200, `${key} upload`);
	}
	// listing needs auth and answers S3 XML
	assert.equal((await fetch(`${base}/library`)).status, 403);
	const listed = await fetch(`${base}/library${q}`);
	assert.equal(listed.status, 200);
	const xml = await listed.text();
	assert.match(xml, /<Name>library<\/Name>/);
	assert.match(xml, /<Key>a\/one\.txt<\/Key>/);
	assert.match(xml, /<Key>b\/three\.txt<\/Key>/);
	const prefix = await (await fetch(`${base}/library?prefix=a%2F&t=t0ken`)).text();
	assert.match(prefix, /<Key>a\/one\.txt<\/Key>/);
	assert.doesNotMatch(prefix, /<Key>b\/three\.txt<\/Key>/);
	// duplicate bucket, non-empty delete, empty delete
	assert.equal((await fetch(`${base}/library${q}`, { method: "PUT" })).status, 409);
	assert.match(await (await fetch(`${base}/library${q}`, { method: "DELETE" })).text(), /BucketNotEmpty/);
	assert.equal((await fetch(`${base}/fresh2${q}`, { method: "PUT" })).status, 200);
	assert.equal((await fetch(`${base}/fresh2${q}`, { method: "DELETE" })).status, 204);
	assert.deepEqual(await listS3Buckets(), ["library"]);
	// traversal-shaped keys are rejected. (An encoded-slash segment decodes to a key containing
	// "/", which the store refuses; literal ".." segments never reach the handler because the
	// URL parser normalizes them away before routing.)
	assert.equal((await fetch(`${base}/library/a%2F..%2Fescape.txt${q}`, { method: "PUT", body: "x" })).status, 400);
	// oversized objects are refused (the configured cap is 256 MB; shrink it via env)
	useEnv(t, "NIFE_WEBUI_S3_MAX_MB", "1");
	try {
		const big = await fetch(`${base}/library/big.txt${q}`, { method: "PUT", body: "x".repeat(2 * 1024 * 1024) });
		assert.equal(big.status, 400);
		assert.match(await big.text(), /EntityTooLarge/);
	}
	finally {
		delete process.env.NIFE_WEBUI_S3_MAX_MB;
	}
	// multipart is explicitly not implemented
	assert.equal((await fetch(`${base}/library?uploads&t=t0ken`, { method: "POST" })).status, 501);
	// delete removes object and sidecar
	assert.equal((await fetch(`${base}/library/a/one.txt${q}`, { method: "DELETE" })).status, 204);
	assert.equal((await fetch(`${base}/library/a/one.txt`)).status, 404);
	assert.deepEqual((await readdir(join(dir, "webui", "s3", "library", "a"))).sort(), ["two.txt", "two.txt.meta"]);
});

test("S3 rejects oversized fixed and chunked PUTs with XML and keeps the previous object intact", async (t) => {
	const dir = await scratch(t);
	useAgentDir(t, dir);
	useEnv(t, "NIFE_WEBUI_S3_MAX_MB", "1");
	const { base } = await s3Server(t);
	const bucket = base + "/size-limit";
	const object = bucket + "/sample.bin";
	const put = (body) => fetch(object + "?t=testtoken", { method: "PUT", duplex: "half", body });
	assert.equal((await fetch(bucket + "?t=testtoken", { method: "PUT" })).status, 200);
	const limit = 1024 * 1024;
	const valid = Buffer.alloc(limit, 17);
	valid[limit - 1] = 42;
	assert.equal((await put(valid)).status, 200);
	async function* chunked() {
		for (let i = 0; i < 32; i++) yield Buffer.alloc(64 * 1024, 1);
	}
	for (const body of [Buffer.alloc(limit + 1), chunked()]) {
		const rejected = await put(body);
		assert.equal(rejected.status, 400);
		assert.match(await rejected.text(), /<Code>EntityTooLarge<\/Code>/);
		assert.deepEqual(Buffer.from(await (await fetch(object)).arrayBuffer()), valid);
		assert.deepEqual((await readdir(join(dir, "webui", "s3", "size-limit"))).sort(), ["sample.bin", "sample.bin.meta"]);
	}
});

test("S3 pruning removes objects past the TTL and empties buckets", async (t) => {
	const dir = await scratch(t);
	useAgentDir(t, dir);
	useEnv(t, "NIFE_WEBUI_S3_TTL_DAYS", "1");
	const { host } = await s3Server(t);
	await putS3Bytes(host, "logs", "old.txt", Buffer.from("old"), "text/plain");
	await putS3Bytes(host, "logs", "new.txt", Buffer.from("new"), "text/plain");
	const past = new Date(Date.now() - 2 * 86_400_000);
	const oldPath = join(dir, "webui", "s3", "logs", "old.txt");
	await utimes(oldPath, past, past);
	await utimes(`${oldPath}.meta`, past, past);
	// the object and its sidecar both go
	assert.equal(await pruneS3Store(host.s3Config), 2);
	assert.deepEqual((await readdir(join(dir, "webui", "s3", "logs"))).sort(), ["new.txt", "new.txt.meta"]);
	// an emptied bucket directory goes away too
	await putS3Bytes(host, "gone", "x.txt", Buffer.from("x"));
	const gonePath = join(dir, "webui", "s3", "gone", "x.txt");
	await utimes(gonePath, past, past);
	await utimes(`${gonePath}.meta`, past, past);
	await pruneS3Store(host.s3Config);
	assert.deepEqual(await listS3Buckets(), ["logs"]);
	// TTL 0 disables pruning entirely
	process.env.NIFE_WEBUI_S3_TTL_DAYS = "0";
	try {
		await utimes(join(dir, "webui", "s3", "logs", "new.txt"), past, past);
		assert.equal(await pruneS3Store(host.s3Config), 0);
	}
	finally {
		delete process.env.NIFE_WEBUI_S3_TTL_DAYS;
	}
	assert.ok((await readdir(join(dir, "webui", "s3", "logs"))).includes("new.txt"));
});

test("S3 urls prefer the published tunnel and config exposes settings", async (t) => {
	const dir = await scratch(t);
	useAgentDir(t, dir);
	const { host } = await s3Server(t);
	assert.equal(s3ObjectUrl(host, "voices", "my ref.wav"), `http://127.0.0.1:${host.port}/voices/my%20ref.wav`);
	host.publicUrls.set(host.port, "https://edge.example.com/t/abc123");
	assert.equal(s3ObjectUrl(host, "voices", "ref.wav"), "https://edge.example.com/t/abc123/voices/ref.wav");
	await putS3Bytes(host, "voices", "ref.wav", Buffer.from("x"));
	const config = await s3PublicConfig(host);
	assert.equal(config.enabled, true);
	assert.equal(config.accessKey, ACCESS_KEY);
	// the secret never rides along: the page only learns whether one is set
	assert.equal(config.hasSecret, true);
	assert.equal(config.secretKey, undefined);
	assert.equal(config.secretFromEnv, false);
	assert.equal(config.endpointPublic, "https://edge.example.com/t/abc123");
	assert.equal(config.endpointLocal, `http://127.0.0.1:${host.port}`);
	assert.equal(config.ttlDays, 7);
	assert.equal(config.maxMb, 256);
	assert.deepEqual(config.buckets, ["voices"]);
});
