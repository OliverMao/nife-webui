/**
 * An S3-protocol object store for the WebUI bridge.
 *
 * Every file the page or a tool uploads — voice references, images, drops — goes through here.
 * Media handed to inference services travels as inline base64 by default, because many inference
 * endpoints cannot fetch an external URL; when the `modelUrls` switch is on (and an upstream is
 * configured) the object is also pushed there and the model gets a public URL to download itself.
 *
 * Wire protocol (path-style, what `aws --endpoint-url` / boto3 / rclone speak):
 *
 *   PUT    /{bucket}            CreateBucket
 *   HEAD   /{bucket}            HeadBucket
 *   DELETE /{bucket}            DeleteBucket (empty only)
 *   GET    /{bucket}            ListObjectsV2 (XML; needs auth)
 *   PUT    /{bucket}/{key}      PutObject (streamed to disk, ETag = MD5)
 *   GET    /{bucket}/{key}      GetObject (public; single `Range` supported)
 *   HEAD   /{bucket}/{key}      HeadObject (public)
 *   DELETE /{bucket}/{key}      DeleteObject
 *   POST   …?uploads / ?delete  501 (multipart upload is not implemented)
 *
 * Auth: the store is always on; there is no user-facing enable switch and legacy `enabled: false`
 * records are ignored. Object reads (GET/HEAD /{bucket}/{key}) are deliberately public — that is
 * what lets a model download by bare URL — so keys are generated or chosen to be unguessable, and
 * the bridge itself stays on 127.0.0.1 unless a tunnel is published. Everything that writes (and
 * listing) must carry AWS SigV4 (header-signed or a presigned URL, credentials from the config or
 * NIFE_WEBUI_S3_ACCESS_KEY / NIFE_WEBUI_S3_SECRET_KEY) or the bridge's own token/login session.
 * `GET/POST /api/s3/config` (authenticated) reads and saves the settings.
 *
 * Objects live under `~/.nife/webui/s3/<bucket>/<key>` with a `<key>.meta` sidecar (ETag, size,
 * content type, upload time). `pruneS3Store()` at bridge start deletes objects older than the
 * configured TTL (default 7 days, 0 disables; NIFE_WEBUI_S3_TTL_DAYS overrides) and empty buckets.
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { getAgentDir } from "nife-coding-agent";

/** The bits of the bridge this store touches; the real Bridge satisfies it structurally. */
export interface S3Host {
	port: number;
	token: string;
	publicUrls: Map<number, string>;
	s3Config: S3Config;
}

/** The persisted, user-editable store settings (Settings → 文件存储, webui.json `s3` record). */
export interface S3Config {
	/** Kept for stored-record compatibility; the store is always enabled (always true). */
	enabled: boolean;
	accessKey: string;
	secretKey: string;
	/** Days an object survives before the start sweep removes it; 0 disables pruning. */
	ttlDays: number;
	maxMb: number;
	/**
	 * When true, media handed to inference services (LLM image payloads, voice-input/ASR audio)
	 * rides as an upstream S3 URL the server fetches itself. Default false: that media travels as
	 * inline base64 instead, because many inference endpoints cannot reach an external URL. Only
	 * takes effect when a valid upstream is configured. TTS voice delivery is not covered by this
	 * switch: voice references always ride as upstream URLs when an upstream exists.
	 */
	modelUrls: boolean;
	/** Remote S3 backend (e.g. the user's own rustfs); uploads go there and come back as public URLs. */
	upstream?: S3UpstreamConfig;
}

/** A remote S3 service the bridge uploads to, signing with SigV4 and handing out public URLs. */
export interface S3UpstreamConfig {
	/** S3 API endpoint, path-style, e.g. https://s3fs.yoobit.cn */
	endpoint: string;
	bucket: string;
	region: string;
	accessKey: string;
	secretKey: string;
	/** Base of the download URLs given to models; defaults to `${endpoint}/${bucket}`. */
	publicBase?: string;
}

export const DEFAULT_S3_CONFIG: S3Config = {
	enabled: true,
	accessKey: "",
	secretKey: "",
	ttlDays: 7,
	maxMb: 256,
	// Inline base64 stays the default: inference servers frequently cannot fetch a URL.
	modelUrls: false,
};

export interface S3Shape {
	bucket: string;
	key: string;
}

/** The bucket the page's drop-upload (`POST /api/upload`) writes into. */
export const UPLOADS_BUCKET = "uploads";

/** First segments the app itself owns; a bucket may never wear one of these names. */
const RESERVED_BUCKETS = new Set(["api", "assets", "index.html", "favicon.ico", "robots.txt"]);

const MAX_KEY_BYTES = 1024;
const SIGV4_ALGORITHM = "AWS4-HMAC-SHA256";
const SIGV4_MAX_SKEW_MS = 15 * 60 * 1000;
const PRESIGN_MAX_EXPIRES_S = 7 * 24 * 60 * 60;
const LIST_MAX_KEYS = 1000;

const CONTENT_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".wav": "audio/wav",
	".mp3": "audio/mpeg",
	".flac": "audio/flac",
	".ogg": "audio/ogg",
	".opus": "audio/ogg",
	".aac": "audio/aac",
	".m4a": "audio/mp4",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".txt": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".pdf": "application/pdf",
};

function contentTypeFor(key: string, declared?: string): string {
	// The extension wins when it maps to a known type: these URLs are handed to models, and a
	// fetch() string body otherwise stamps text/plain onto every audio or image upload.
	const fromExtension = CONTENT_TYPES[extname(key).toLowerCase()];
	if (fromExtension) return fromExtension;
	const cleaned = (declared ?? "").split(";")[0].trim().toLowerCase();
	if (/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(cleaned)) return cleaned;
	return "application/octet-stream";
}

function s3Root(): string {
	return join(dirname(getAgentDir()), "webui", "s3");
}

function bucketDir(bucket: string): string {
	return join(s3Root(), bucket);
}

function s3Text(value: unknown, max: number): string {
	return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function s3Integer(value: unknown, min: number, max: number, fallback: number): number {
	const parsed = typeof value === "number" ? value
		: typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(max, Math.max(min, Math.floor(parsed)));
}

/** Read the persisted `s3` record leniently: anything unreadable falls back to the defaults. */
export function parseS3ConfigRecord(value: unknown): S3Config {
	const record = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
	const rawUpstream = record.upstream && typeof record.upstream === "object" && !Array.isArray(record.upstream)
		? (record.upstream as Record<string, unknown>) : undefined;
	const parsed: S3Config = {
		// The file store is always on; older records that stored `enabled: false` are ignored.
		enabled: true,
		accessKey: s3Text(record.accessKey, 128),
		secretKey: s3Text(record.secretKey, 256),
		ttlDays: s3Integer(record.ttlDays, 0, 3650, DEFAULT_S3_CONFIG.ttlDays),
		maxMb: s3Integer(record.maxMb, 1, 10240, DEFAULT_S3_CONFIG.maxMb),
		// Anything but a strict true keeps the base64 default.
		modelUrls: record.modelUrls === true,
	};
	if (rawUpstream) {
		const publicBase = s3Text(rawUpstream.publicBase, 500);
		parsed.upstream = {
			endpoint: s3Text(rawUpstream.endpoint, 500),
			bucket: s3Text(rawUpstream.bucket, 63),
			region: s3Text(rawUpstream.region, 32) || "us-east-1",
			accessKey: s3Text(rawUpstream.accessKey, 128),
			secretKey: s3Text(rawUpstream.secretKey, 256),
			...(publicBase ? { publicBase } : {}),
		};
	}
	return parsed;
}

/** Merge a settings-page payload over the current config; bad fields throw with a clear message. */
export function normalizeS3ConfigInput(input: Record<string, unknown>, current: S3Config): S3Config {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("S3 config must be a JSON object");
	const next: S3Config = { ...current, enabled: true };
	// `enabled` from older pages is accepted and ignored: the store is not user-toggleable.
	if ("accessKey" in input || "secretKey" in input) {
		const pick = (value: unknown, max: number, label: string): string => {
			if (value === undefined || value === null) return "";
			if (typeof value !== "string") throw new Error(`${label} must be a string`);
			return value.trim().slice(0, max);
		};
		if ("accessKey" in input) next.accessKey = pick(input.accessKey, 128, "accessKey");
		if ("secretKey" in input) next.secretKey = pick(input.secretKey, 256, "secretKey");
	}
	if ("ttlDays" in input) {
		const days = typeof input.ttlDays === "number" ? input.ttlDays
			: typeof input.ttlDays === "string" && input.ttlDays.trim() !== "" ? Number(input.ttlDays) : NaN;
		if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Error("ttlDays must be an integer between 0 and 3650");
		next.ttlDays = days;
	}
	if ("maxMb" in input) {
		const mb = typeof input.maxMb === "number" ? input.maxMb
			: typeof input.maxMb === "string" && input.maxMb.trim() !== "" ? Number(input.maxMb) : NaN;
		if (!Number.isInteger(mb) || mb < 1 || mb > 10240) throw new Error("maxMb must be an integer between 1 and 10240");
		next.maxMb = mb;
	}
	if ("modelUrls" in input) {
		if (typeof input.modelUrls !== "boolean") throw new Error("modelUrls must be a boolean");
		next.modelUrls = input.modelUrls;
	}
	if ("upstream" in input) {
		const upstream = normalizeUpstreamInput(input.upstream, current.upstream);
		if (upstream) next.upstream = upstream;
		else delete next.upstream;
	}
	return next;
}

/** Merge the settings page's `upstream` object; a blank secret keeps the stored one. */
function normalizeUpstreamInput(raw: unknown, currentUpstream: S3UpstreamConfig | undefined): S3UpstreamConfig | undefined {
	if (raw === null || raw === undefined || raw === "") return undefined;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("upstream must be an object");
	const sent = raw as Record<string, unknown>;
	const field = (name: keyof S3UpstreamConfig, max: number): string => {
		if (!(name in sent)) return (currentUpstream?.[name] as string | undefined) ?? "";
		const value = sent[name];
		if (value === undefined || value === null) return "";
		if (typeof value !== "string") throw new Error(`upstream.${name} must be a string`);
		return value.trim().slice(0, max);
	};
	const endpoint = field("endpoint", 500);
	const bucket = field("bucket", 63);
	const accessKey = field("accessKey", 128);
	// the page never echoes the secret back: a blank field keeps the stored one
	const secretKey = field("secretKey", 256) || (currentUpstream?.secretKey ?? "");
	const region = field("region", 32) || "us-east-1";
	const publicBase = field("publicBase", 500);
	if (!endpoint || !bucket || !accessKey || !secretKey) return undefined;
	return { endpoint, bucket, region, accessKey, secretKey, ...(publicBase ? { publicBase } : {}) };
}

/** A fresh key pair for a store that was enabled without one (the bridge persists it). */
export function generateS3Keys(): { accessKey: string; secretKey: string } {
	return {
		accessKey: `NIFE${randomBytes(8).toString("hex").toUpperCase()}`,
		secretKey: randomBytes(30).toString("base64url"),
	};
}

/** Env pair wins; otherwise the persisted config keys ("" until generated or filled in). */
export function resolveS3Credentials(config: S3Config): { accessKey: string; secretKey: string; source: "env" | "config" } {
	const envKey = (process.env.NIFE_WEBUI_S3_ACCESS_KEY ?? "").trim();
	const envSecret = (process.env.NIFE_WEBUI_S3_SECRET_KEY ?? "").trim();
	if (envKey && envSecret) return { accessKey: envKey, secretKey: envSecret, source: "env" };
	return { accessKey: config.accessKey, secretKey: config.secretKey, source: "config" };
}

/** Configured limits, with the env vars overriding per call. */
export function resolveS3Limits(config: S3Config): { maxBytes: number; ttlDays: number } {
	const envMb = (process.env.NIFE_WEBUI_S3_MAX_MB ?? "").trim();
	const envDays = (process.env.NIFE_WEBUI_S3_TTL_DAYS ?? "").trim();
	const maxMb = envMb !== "" && Number.isFinite(Number(envMb)) && Number(envMb) > 0
		? Number(envMb) : config.maxMb || DEFAULT_S3_CONFIG.maxMb;
	const ttlDays = envDays !== "" && Number.isFinite(Number(envDays))
		? Math.max(0, Math.floor(Number(envDays)))
		: Math.max(0, Math.floor(config.ttlDays ?? DEFAULT_S3_CONFIG.ttlDays));
	return { maxBytes: Math.max(1, maxMb) * 1024 * 1024, ttlDays };
}

/* ------------------------------------------------------------------ upstream (remote S3) */

/** The remote backend when it is fully configured; null means uploads stay in the built-in store. */
export function resolveUpstream(config: S3Config): S3UpstreamConfig | null {
	const up = config.upstream;
	if (!up?.endpoint || !up.bucket || !up.accessKey || !up.secretKey) return null;
	return up;
}

function encodeKeySegments(key: string): string {
	return key.split("/").map((segment) => rfc3986(segment)).join("/");
}

function upstreamHost(up: S3UpstreamConfig): string {
	return new URL(up.endpoint).host;
}

/**
 * Outgoing SigV4 headers for an upstream request. The host header is signed but fetch sets it;
 * the three signed headers below are the ones the request must carry verbatim.
 */
function upstreamRequestHeaders(
	up: S3UpstreamConfig,
	method: string,
	canonicalUri: string,
	body: Buffer,
): Record<string, string> {
	const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
	const dateStamp = amzDate.slice(0, 8);
	const payloadHash = createHash("sha256").update(body).digest("hex");
	const signed: Record<string, string> = {
		host: upstreamHost(up),
		"x-amz-content-sha256": payloadHash,
		"x-amz-date": amzDate,
	};
	const names = Object.keys(signed).sort();
	const canonicalHeaders = names.map((name) => `${name}:${signed[name]}\n`).join("");
	const canonicalRequest = [method, canonicalUri, "", canonicalHeaders, names.join(";"), payloadHash].join("\n");
	const scope = `${dateStamp}/${up.region}/s3/aws4_request`;
	const stringToSign = [SIGV4_ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
	const signature = hmac(signingKey(up.secretKey, dateStamp, up.region, "s3"), stringToSign).toString("hex");
	return {
		"x-amz-content-sha256": payloadHash,
		"x-amz-date": amzDate,
		Authorization: `${SIGV4_ALGORITHM} Credential=${up.accessKey}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
	};
}

/** The download URL handed to a model: the public base (or endpoint/bucket) plus the encoded key. */
export function upstreamObjectUrl(up: S3UpstreamConfig, key: string): string {
	const base = (up.publicBase || `${up.endpoint}/${up.bucket}`).replace(/\/+$/, "");
	return `${base}/${encodeKeySegments(key)}`;
}

function upstreamApiUrl(up: S3UpstreamConfig, key: string): string {
	return `${up.endpoint.replace(/\/+$/, "")}/${up.bucket}/${encodeKeySegments(key)}`;
}

/** Signed PUT to the remote S3; resolves to the public download URL. */
export async function putObjectToUpstream(up: S3UpstreamConfig, key: string, bytes: Buffer): Promise<string> {
	const headers = upstreamRequestHeaders(up, "PUT", `/${up.bucket}/${encodeKeySegments(key)}`, bytes);
	const response = await fetch(upstreamApiUrl(up, key), {
		method: "PUT",
		headers: { ...headers, "content-type": contentTypeFor(key) },
		body: new Uint8Array(bytes),
		signal: AbortSignal.timeout(120_000),
	});
	if (!response.ok) {
		const snippet = (await response.text()).trim().slice(0, 200);
		throw new Error(`upstream S3 upload failed (${response.status})${snippet ? `: ${snippet}` : ""}`);
	}
	return upstreamObjectUrl(up, key);
}

/** Signed DELETE from the remote S3; a missing object is not an error. */
export async function deleteObjectFromUpstream(up: S3UpstreamConfig, key: string): Promise<void> {
	const headers = upstreamRequestHeaders(up, "DELETE", `/${up.bucket}/${encodeKeySegments(key)}`, Buffer.alloc(0));
	const response = await fetch(upstreamApiUrl(up, key), { method: "DELETE", headers, signal: AbortSignal.timeout(60_000) });
	if (!response.ok && response.status !== 404) {
		const snippet = (await response.text()).trim().slice(0, 200);
		throw new Error(`upstream S3 delete failed (${response.status})${snippet ? `: ${snippet}` : ""}`);
	}
}

/** Is this a name a bucket may have? S3's DNS rules, kept permissive but collision-safe. */
function validBucketName(name: string): boolean {
	return /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(name) && !name.includes("..");
}

/**
 * Does this request address the store? Only shapes that cannot collide with the page itself:
 * write methods accept any valid, unreserved bucket name; GET additionally requires the bucket to
 * exist on disk, so static asset paths keep serving the app.
 */
export function s3RequestShape(method: string, path: string): S3Shape | null {
	const segments = path.split("/").filter(Boolean);
	if (!segments.length) return null;
	const bucket = segments[0];
	if (!validBucketName(bucket) || RESERVED_BUCKETS.has(bucket)) return null;
	if (method === "GET" && !existsSync(bucketDir(bucket))) return null;
	return { bucket, key: segments.length > 1 ? segments.slice(1).join("/") : "" };
}

export function s3EndpointUrl(b: S3Host): string {
	return b.publicUrls.get(b.port) ?? `http://127.0.0.1:${b.port}`;
}

/** The URL a model fetches an object from: the published tunnel URL when there is one. */
export function s3ObjectUrl(b: S3Host, bucket: string, key: string): string {
	const base = s3EndpointUrl(b).replace(/\/+$/, "");
	return `${base}/${bucket}/${key.split("/").map((segment) => encodeURIComponent(segment)).join("/")}`;
}

export async function ensureS3Bucket(bucket: string): Promise<void> {
	await mkdir(bucketDir(bucket), { recursive: true });
}

interface ObjectMeta {
	etag: string;
	size: number;
	contentType: string;
	uploadedAt: string;
}

function metaPath(objectPath: string): string {
	return `${objectPath}.meta`;
}

async function readMeta(objectPath: string): Promise<ObjectMeta | undefined> {
	try {
		const parsed = JSON.parse(await readFile(metaPath(objectPath), "utf8")) as ObjectMeta;
		return parsed && typeof parsed.etag === "string" ? parsed : undefined;
	}
	catch {
		return undefined;
	}
}

async function writeMeta(objectPath: string, meta: ObjectMeta): Promise<void> {
	await writeFile(metaPath(objectPath), JSON.stringify(meta), "utf8");
}

/** Decode and validate a raw key (percent-encoded segments joined with "/") to its file path. */
function objectPathFor(bucket: string, rawKey: string): string {
	const root = resolve(bucketDir(bucket));
	const parts = rawKey.split("/");
	const decoded: string[] = [];
	for (const part of parts) {
		let value: string;
		try {
			value = decodeURIComponent(part);
		}
		catch {
			throw new S3Error(400, "InvalidArgument", "key contains invalid percent-encoding");
		}
		if (!value || value === "." || value === ".." || value.includes("/") || value.includes("\\") ||
			// eslint-disable-next-line no-control-regex
			/[\u0000-\u001f\u007f]/.test(value)) {
			throw new S3Error(400, "InvalidArgument", "key contains an invalid segment");
		}
		decoded.push(value);
	}
	const key = decoded.join("/");
	if (Buffer.byteLength(key, "utf8") > MAX_KEY_BYTES) {
		throw new S3Error(400, "InvalidArgument", `key is longer than ${MAX_KEY_BYTES} bytes`);
	}
	const path = resolve(join(root, ...decoded));
	if (path !== root && !path.startsWith(root + sep)) {
		throw new S3Error(400, "InvalidArgument", "key escapes the bucket");
	}
	return path;
}

/** Errors carry the S3 XML shape; anything else becomes a 500 InternalError. */
export class S3Error extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

function xmlEscape(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function s3ErrorXml(code: string, message: string, resource: string): string {
	return `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${xmlEscape(code)}</Code>` +
		`<Message>${xmlEscape(message)}</Message><Resource>${xmlEscape(resource)}</Resource>` +
		`<RequestId>${randomUUID()}</RequestId></Error>`;
}

function sendXml(res: ServerResponse, status: number, xml: string): void {
	res.writeHead(status, {
		"content-type": "application/xml; charset=utf-8",
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
		"access-control-allow-origin": "*",
	});
	res.end(xml);
}

function sendError(res: ServerResponse, error: unknown, resource: string): void {
	if (error instanceof S3Error) return sendXml(res, error.status, s3ErrorXml(error.code, error.message, resource));
	const message = error instanceof Error ? error.message : "internal error";
	sendXml(res, 500, s3ErrorXml("InternalError", message, resource));
}

/* ------------------------------------------------------------------ SigV4 */

function hmac(key: string | Buffer, value: string): Buffer {
	return createHmac("sha256", key).update(value, "utf8").digest();
}

function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function signingKey(secret: string, date: string, region: string, service: string): Buffer {
	let key = hmac(`AWS4${secret}`, date);
	key = hmac(key, region);
	key = hmac(key, service);
	return hmac(key, "aws4_request");
}

function rfc3986(value: string): string {
	return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * The canonical query string: every parameter RFC3986-encoded, sorted by encoded name then value,
 * minus `exclude` (presigned requests sign everything but X-Amz-Signature).
 */
function canonicalQueryString(search: string, exclude?: Set<string>): string {
	const pairs: [string, string][] = [];
	for (const part of search.replace(/^\?/, "").split("&")) {
		if (!part) continue;
		const eq = part.indexOf("=");
		const rawName = eq >= 0 ? part.slice(0, eq) : part;
		const rawValue = eq >= 0 ? part.slice(eq + 1) : "";
		let name: string;
		let value: string;
		try {
			name = decodeURIComponent(rawName);
			value = decodeURIComponent(rawValue.replace(/\+/g, " "));
		}
		catch {
			throw new S3Error(400, "InvalidArgument", "query contains invalid percent-encoding");
		}
		if (exclude?.has(name.toLowerCase())) continue;
		pairs.push([rfc3986(name), rfc3986(value)]);
	}
	pairs.sort((left, right) => (left[0] === right[0]
		? (left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0)
		: (left[0] < right[0] ? -1 : 1)));
	return pairs.map(([name, value]) => `${name}=${value}`).join("&");
}

function canonicalHeaders(req: IncomingMessage, names: string[]): string {
	return names.map((name) => `${name}:${String(req.headers[name] ?? "").trim().replace(/\s+/g, " ")}\n`).join("");
}

function parseAmzDate(value: string): number {
	const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
	if (!match) return NaN;
	return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]),
		Number(match[4]), Number(match[5]), Number(match[6]));
}

function safeEqualHex(expected: string, actual: string): boolean {
	const left = Buffer.from(expected, "hex");
	const right = Buffer.from(actual, "hex");
	return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

interface CredentialParts {
	accessKey: string;
	date: string;
	region: string;
	service: string;
}

function parseCredential(value: string): CredentialParts {
	const parts = (value ?? "").split("/");
	if (parts.length !== 5 || parts[4] !== "aws4_request" || !parts[0] || !/^\d{8}$/.test(parts[1])) {
		throw new S3Error(400, "InvalidRequest", "malformed X-Amz-Credential / Credential");
	}
	return { accessKey: parts[0], date: parts[1], region: parts[2], service: parts[3] };
}

function checkAccessKey(credential: CredentialParts, accessKey: string): void {
	if (credential.accessKey !== accessKey) {
		throw new S3Error(403, "InvalidAccessKeyId", "the AWS access key id does not exist");
	}
}

function checkSkew(amzDate: string): number {
	const started = parseAmzDate(amzDate);
	if (Number.isNaN(started)) throw new S3Error(400, "InvalidRequest", "malformed X-Amz-Date");
	const skew = Math.abs(Date.now() - started);
	if (skew > SIGV4_MAX_SKEW_MS) {
		throw new S3Error(403, "RequestTimeTooSkewed", `request timestamp differs from server time by more than 15 minutes (${skew} ms)`);
	}
	return started;
}

function signStringToSign(secret: string, credential: CredentialParts, amzDate: string, canonicalRequest: string): string {
	const scope = `${credential.date}/${credential.region}/${credential.service}/aws4_request`;
	const stringToSign = [SIGV4_ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
	return hmac(signingKey(secret, credential.date, credential.region, credential.service), stringToSign).toString("hex");
}

/** Header-signed requests: `Authorization: AWS4-HMAC-SHA256 Credential=…, SignedHeaders=…, Signature=…`. */
function verifySigV4Header(req: IncomingMessage, url: URL, header: string, credentials: { accessKey: string; secretKey: string }): void {
	const match = /^AWS4-HMAC-SHA256\s+Credential=([^,]+),\s*SignedHeaders=([^,]+),\s*Signature=([a-fA-F0-9]{64})$/i.exec(header.trim());
	if (!match) throw new S3Error(400, "InvalidRequest", "malformed Authorization header");
	const [, rawCredential, rawSignedHeaders, signature] = match;
	const credential = parseCredential(rawCredential);
	checkAccessKey(credential, credentials.accessKey);
	const amzDate = req.headers["x-amz-date"];
	if (typeof amzDate !== "string") throw new S3Error(400, "InvalidRequest", "x-amz-date header is required");
	checkSkew(amzDate);
	const signedHeaders = rawSignedHeaders.split(";").map((name) => name.trim().toLowerCase()).filter(Boolean);
	if (!signedHeaders.length || !signedHeaders.includes("host")) {
		throw new S3Error(400, "InvalidRequest", "host must be a signed header");
	}
	const payloadHash = req.headers["x-amz-content-sha256"];
	if (typeof payloadHash !== "string" || !payloadHash.trim()) {
		throw new S3Error(400, "InvalidRequest", "x-amz-content-sha256 header is required");
	}
	if (/streaming|chunked/i.test(payloadHash)) {
		throw new S3Error(501, "NotImplemented", "aws-chunked payload signing is not supported; send a fixed-length body");
	}
	const canonicalRequest = [
		(req.method ?? "GET").toUpperCase(),
		url.pathname,
		canonicalQueryString(url.search),
		canonicalHeaders(req, signedHeaders),
		signedHeaders.join(";"),
		payloadHash.trim(),
	].join("\n");
	const expected = signStringToSign(credentials.secretKey, credential, amzDate, canonicalRequest);
	if (!safeEqualHex(expected, signature.toLowerCase())) {
		throw new S3Error(403, "SignatureDoesNotMatch", "the request signature we calculated does not match the signature you provided");
	}
}

/** Presigned (query-string) requests: everything except X-Amz-Signature is signed, payload UNSIGNED. */
function verifySigV4Presigned(req: IncomingMessage, url: URL, credentials: { accessKey: string; secretKey: string }): void {
	const params = url.searchParams;
	if ((params.get("X-Amz-Algorithm") ?? "") !== SIGV4_ALGORITHM) {
		throw new S3Error(400, "InvalidRequest", "X-Amz-Algorithm must be AWS4-HMAC-SHA256");
	}
	const credential = parseCredential(params.get("X-Amz-Credential") ?? "");
	checkAccessKey(credential, credentials.accessKey);
	const amzDate = params.get("X-Amz-Date") ?? "";
	const started = checkSkew(amzDate);
	const expires = Number(params.get("X-Amz-Expires"));
	if (!Number.isInteger(expires) || expires <= 0 || expires > PRESIGN_MAX_EXPIRES_S) {
		throw new S3Error(400, "InvalidRequest", `X-Amz-Expires must be an integer in (0, ${PRESIGN_MAX_EXPIRES_S}]`);
	}
	if (started + expires * 1000 <= Date.now()) {
		throw new S3Error(403, "AccessDenied", "request has expired");
	}
	const signedHeaders = (params.get("X-Amz-SignedHeaders") ?? "").split(";").map((name) => name.trim().toLowerCase()).filter(Boolean);
	const signature = params.get("X-Amz-Signature") ?? "";
	if (!signedHeaders.length || !/^[a-fA-F0-9]{64}$/.test(signature)) {
		throw new S3Error(400, "InvalidRequest", "malformed presigned URL");
	}
	const canonicalRequest = [
		(req.method ?? "GET").toUpperCase(),
		url.pathname,
		canonicalQueryString(url.search, new Set(["x-amz-signature"])),
		canonicalHeaders(req, signedHeaders),
		signedHeaders.join(";"),
		"UNSIGNED-PAYLOAD",
	].join("\n");
	const expected = signStringToSign(credentials.secretKey, credential, amzDate, canonicalRequest);
	if (!safeEqualHex(expected, signature)) {
		throw new S3Error(403, "SignatureDoesNotMatch", "the request signature we calculated does not match the signature you provided");
	}
}

/**
 * Write authorization: SigV4 when the request carries it (header or presigned), otherwise the
 * bridge's own token/login session. Object reads never come through here — they are public.
 */
async function authorizeWrite(
	b: S3Host,
	req: IncomingMessage,
	url: URL,
	bridgeAuthorized?: (req: IncomingMessage, url: URL) => Promise<boolean>,
): Promise<void> {
	const credentials = resolveS3Credentials(b.s3Config);
	const header = req.headers.authorization;
	if (typeof header === "string" && header.trim().toUpperCase().startsWith(SIGV4_ALGORITHM)) {
		verifySigV4Header(req, url, header, credentials);
		return;
	}
	if (url.searchParams.has("X-Amz-Signature") || url.searchParams.has("x-amz-signature")) {
		verifySigV4Presigned(req, url, credentials);
		return;
	}
	const allowed = bridgeAuthorized ? await bridgeAuthorized(req, url) : url.searchParams.get("t") === b.token;
	if (!allowed) {
		throw new S3Error(403, "AccessDenied", "write requires an AWS SigV4 signature, a presigned URL, or the bridge token");
	}
}

/* ------------------------------------------------------------------ operations */

async function createBucket(res: ServerResponse, shape: S3Shape): Promise<void> {
	if (existsSync(bucketDir(shape.bucket))) {
		throw new S3Error(409, "BucketAlreadyExists", `the requested bucket name '${shape.bucket}' is already in use`);
	}
	// recursive: the store root itself may not exist yet on a fresh install
	await mkdir(bucketDir(shape.bucket), { recursive: true });
	res.writeHead(200, {
		location: `/${shape.bucket}/`,
		"access-control-allow-origin": "*",
		"cache-control": "no-store",
	});
	res.end();
}

async function headBucket(res: ServerResponse, shape: S3Shape): Promise<void> {
	const exists = existsSync(bucketDir(shape.bucket));
	res.writeHead(exists ? 200 : 404, { "access-control-allow-origin": "*", "cache-control": "no-store" });
	res.end();
}

async function deleteBucket(res: ServerResponse, shape: S3Shape): Promise<void> {
	const dir = bucketDir(shape.bucket);
	if (!existsSync(dir)) throw new S3Error(404, "NoSuchBucket", "the specified bucket does not exist");
	if (shape.bucket === UPLOADS_BUCKET) {
		throw new S3Error(403, "AccessDenied", `the '${UPLOADS_BUCKET}' bucket is managed by the WebUI and cannot be deleted`);
	}
	const entries = await readdir(dir);
	if (entries.length) throw new S3Error(409, "BucketNotEmpty", "the bucket you tried to delete is not empty");
	await rm(dir, { recursive: true, force: true });
	res.writeHead(204, { "access-control-allow-origin": "*", "cache-control": "no-store" });
	res.end();
}

async function putObject(req: IncomingMessage, res: ServerResponse, shape: S3Shape, b: S3Host): Promise<void> {
	const dir = bucketDir(shape.bucket);
	if (!existsSync(dir)) throw new S3Error(404, "NoSuchBucket", "the specified bucket does not exist");
	const objectPath = objectPathFor(shape.bucket, shape.key);
	await mkdir(dirname(objectPath), { recursive: true });
	const { maxBytes } = resolveS3Limits(b.s3Config);
	// Reject a declared oversize before creating a temporary file.
	const rawLength = req.headers["content-length"];
	const declaredLength = rawLength === undefined ? NaN : Number(rawLength);
	if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
		throw new S3Error(400, "EntityTooLarge", `object exceeds the ${Math.round(maxBytes / 1024 / 1024)} MB limit`);
	}
	const temporary = `${objectPath}.tmp-${randomBytes(6).toString("hex")}`;
	const hash = createHash("md5");
	let size = 0;
	const output = await open(temporary, "wx");
	try {
		try {
			// An early exit from the default iterator destroys the HTTP socket.
			for await (const chunk of req.iterator({ destroyOnReturn: false })) {
				const buffer = chunk as Buffer;
				size += buffer.length;
				if (size > maxBytes) {
					throw new S3Error(400, "EntityTooLarge", `object exceeds the ${Math.round(maxBytes / 1024 / 1024)} MB limit`);
				}
				hash.update(buffer);
				await output.writeFile(buffer);
			}
		} finally {
			await output.close();
		}
		await rename(temporary, objectPath);
	}
	catch (error) {
		await rm(temporary, { force: true });
		throw error;
	}
	const etag = hash.digest("hex");
	const key = objectPath.slice(dir.length + 1).split(sep).join("/");
	await writeMeta(objectPath, {
		etag,
		size,
		contentType: contentTypeFor(key, typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined),
		uploadedAt: new Date().toISOString(),
	});
	// S3 clients ignore the PutObject body; the JSON carries the URL a model can fetch instead.
	const body = JSON.stringify({ bucket: shape.bucket, key, etag, size, url: s3ObjectUrl(b, shape.bucket, key) });
	res.writeHead(200, {
		etag: `"${etag}"`,
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
		"access-control-allow-origin": "*",
		"access-control-expose-headers": "ETag",
	});
	res.end(body);
}

async function listObjects(req: IncomingMessage, res: ServerResponse, shape: S3Shape, url: URL): Promise<void> {
	const dir = bucketDir(shape.bucket);
	if (!existsSync(dir)) throw new S3Error(404, "NoSuchBucket", "the specified bucket does not exist");
	const params = url.searchParams;
	const prefix = params.get("prefix") ?? "";
	const maxKeysRaw = Number(params.get("max-keys") ?? "");
	const maxKeys = Number.isFinite(maxKeysRaw) && maxKeysRaw > 0 ? Math.min(Math.floor(maxKeysRaw), LIST_MAX_KEYS) : LIST_MAX_KEYS;
	const keys = await walkKeys(dir, dir);
	const startAfter = params.get("continuation-token");
	let after = "";
	if (startAfter) {
		try {
			after = Buffer.from(startAfter, "base64url").toString("utf8");
		}
		catch {
			after = "";
		}
	}
	const filtered = keys
		.filter((key) => (!prefix || key.startsWith(prefix)) && (!after || key > after))
		.slice(0, maxKeys);
	const truncated = keys.filter((key) => (!prefix || key.startsWith(prefix)) && (!after || key > after)).length > filtered.length;
	const contents: string[] = [];
	for (const key of filtered) {
		const objectPath = objectPathFor(shape.bucket, key);
		let info;
		try {
			info = await stat(objectPath);
		}
		catch {
			continue;
		}
		const meta = await readMeta(objectPath);
		contents.push(
			`<Contents><Key>${xmlEscape(key)}</Key>` +
			`<LastModified>${info.mtime.toISOString()}</LastModified>` +
			`<ETag>&quot;${meta?.etag ?? ""}&quot;</ETag><Size>${info.size}</Size>` +
			`<StorageClass>STANDARD</StorageClass></Contents>`,
		);
	}
	const nextToken = truncated && filtered.length ? Buffer.from(filtered[filtered.length - 1], "utf8").toString("base64url") : "";
	const xml = `<?xml version="1.0" encoding="UTF-8"?>` +
		`<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
		`<Name>${xmlEscape(shape.bucket)}</Name><Prefix>${xmlEscape(prefix)}</Prefix>` +
		`<KeyCount>${filtered.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys>` +
		`<IsTruncated>${truncated}</IsTruncated>` +
		(nextToken ? `<NextContinuationToken>${xmlEscape(nextToken)}</NextContinuationToken>` : "") +
		contents.join("") +
		`</ListBucketResult>`;
	sendXml(res, 200, xml);
}

async function walkKeys(dir: string, root: string): Promise<string[]> {
	const out: string[] = [];
	async function walk(current: string): Promise<void> {
		let entries;
		try {
			entries = await readdir(current, { withFileTypes: true });
		}
		catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name.endsWith(".meta") || entry.name.includes(".tmp-")) continue;
			const full = join(current, entry.name);
			if (entry.isDirectory()) await walk(full);
			else out.push(relative(root, full).split(sep).join("/"));
		}
	}
	await walk(dir);
	return out.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

function parseRange(header: string, size: number): [number, number] | undefined {
	if (header.includes(",")) return undefined;
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match || (!match[1] && !match[2])) return undefined;
	if (match[1] && match[2]) return [Number(match[1]), Math.min(Number(match[2]), size - 1)];
	if (match[1]) return [Number(match[1]), size - 1];
	return [Math.max(size - Number(match[2]), 0), size - 1];
}

async function getObject(req: IncomingMessage, res: ServerResponse, shape: S3Shape, headOnly: boolean): Promise<void> {
	const objectPath = objectPathFor(shape.bucket, shape.key);
	let info;
	try {
		info = await stat(objectPath);
	}
	catch {
		throw new S3Error(404, "NoSuchKey", "the specified key does not exist");
	}
	if (!info.isFile()) throw new S3Error(404, "NoSuchKey", "the specified key does not exist");
	const meta = await readMeta(objectPath);
	const headers: Record<string, string | number> = {
		"content-type": meta?.contentType || contentTypeFor(objectPath),
		"accept-ranges": "bytes",
		"cache-control": "no-store",
		"access-control-allow-origin": "*",
		"access-control-expose-headers": "Content-Length, Content-Range, ETag",
		etag: `"${meta?.etag ?? ""}"`,
		"last-modified": info.mtime.toUTCString(),
	};
	const rangeHeader = req.headers.range;
	const range = typeof rangeHeader === "string" ? parseRange(rangeHeader, info.size) : undefined;
	if (range) {
		const [start, end] = range;
		if (start > end || start >= info.size) {
			throw new S3Error(416, "InvalidRange", `the requested range is not satisfiable for object size ${info.size}`);
		}
		res.writeHead(206, { ...headers, "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${info.size}` });
		if (headOnly) {
			res.end();
			return;
		}
		const stream = createReadStream(objectPath, { start, end });
		stream.on("error", () => res.destroy());
		stream.pipe(res);
		return;
	}
	res.writeHead(200, { ...headers, "content-length": info.size });
	if (headOnly) {
		res.end();
		return;
	}
	const stream = createReadStream(objectPath);
	stream.on("error", () => res.destroy());
	stream.pipe(res);
}

async function deleteObject(res: ServerResponse, shape: S3Shape): Promise<void> {
	const objectPath = objectPathFor(shape.bucket, shape.key);
	await rm(objectPath, { force: true });
	await rm(metaPath(objectPath), { force: true });
	res.writeHead(204, { "access-control-allow-origin": "*", "cache-control": "no-store" });
	res.end();
}

/* ------------------------------------------------------------------ request entry */

export interface S3RouteOptions {
	/** The bridge's own auth (token query or login session); defaults to the token check. */
	bridgeAuthorized?: (req: IncomingMessage, url: URL) => Promise<boolean>;
}

/**
 * Serve one S3-protocol request. `shape` comes from `s3RequestShape`, `url` is the raw parsed
 * request URL (its pathname still carries any tunnel mount prefix — that is what a client signed).
 */
export async function handleS3Request(
	b: S3Host,
	req: IncomingMessage,
	res: ServerResponse,
	url: URL,
	shape: S3Shape,
	options: S3RouteOptions = {},
): Promise<void> {
	const method = (req.method ?? "GET").toUpperCase();
	const resource = `/${shape.bucket}${shape.key ? `/${shape.key}` : ""}`;
	try {
		res.setHeader("access-control-allow-origin", "*");
		res.setHeader("access-control-allow-methods", "GET, PUT, HEAD, POST, DELETE, OPTIONS");
		res.setHeader("access-control-allow-headers", "*");
		res.setHeader("access-control-expose-headers", "ETag, Content-Length, Content-Range, x-amz-request-id");
		res.setHeader("x-amz-request-id", randomUUID());
		if (method === "OPTIONS") {
			res.writeHead(204, { "cache-control": "no-store" });
			res.end();
			return;
		}
		// Browser clients get the bridge's own same-origin rule; S3 tools send no Origin at all.
		const origin = req.headers.origin;
		if (origin) {
			const host = req.headers.host ?? "";
			const sameOrigin = [
				`http://127.0.0.1:${b.port}`,
				`http://localhost:${b.port}`,
				`http://${host}`,
				`https://${host}`,
			];
			if (!sameOrigin.includes(origin)) throw new S3Error(403, "AccessDenied", "cross-origin request denied");
		}
		const isObjectRead = shape.key !== "" && (method === "GET" || method === "HEAD");
		if (!isObjectRead) {
			await authorizeWrite(b, req, url, options.bridgeAuthorized);
		}
		if (method === "PUT" && shape.key === "") return await createBucket(res, shape);
		if (method === "HEAD" && shape.key === "") return await headBucket(res, shape);
		if (method === "DELETE" && shape.key === "") return await deleteBucket(res, shape);
		if (method === "GET" && shape.key === "") return await listObjects(req, res, shape, url);
		if (method === "PUT") return await putObject(req, res, shape, b);
		if (method === "GET") return await getObject(req, res, shape, false);
		if (method === "HEAD") return await getObject(req, res, shape, true);
		if (method === "DELETE") return await deleteObject(res, shape);
		if (method === "POST") {
			throw new S3Error(501, "NotImplemented", "multipart upload and multi-delete are not implemented; use single PUT objects");
		}
		throw new S3Error(405, "MethodNotAllowed", `the requested method ${method} is not supported`);
	}
	catch (error) {
		if (res.headersSent || res.writableEnded || res.destroyed) {
			res.destroy();
			return;
		}
		const method = (req.method ?? "").toUpperCase();
		if (error instanceof S3Error && error.code === "EntityTooLarge") {
			// Discard pending bytes without buffering. Closing while the client is still
			// sending can reset the socket before it receives the XML error on Windows.
			req.resume();
		} else if (method !== "GET" && method !== "HEAD" && !req.readableEnded) {
			// Other rejections (including failed auth) should not keep accepting the body.
			res.setHeader("connection", "close");
		}
		sendError(res, error, resource);
	}
}

/* ------------------------------------------------------------------ in-process helpers */

/** Store bytes from inside the bridge (drop uploads, agent tools) and return their public URL. */
export async function putS3Bytes(
	b: S3Host,
	bucket: string,
	key: string,
	bytes: Buffer,
	contentType?: string,
): Promise<{ path: string; etag: string; size: number; url: string }> {
	await ensureS3Bucket(bucket);
	const objectPath = objectPathFor(bucket, key);
	await mkdir(dirname(objectPath), { recursive: true });
	await writeFile(objectPath, bytes);
	const etag = createHash("md5").update(bytes).digest("hex");
	await writeMeta(objectPath, {
		etag,
		size: bytes.length,
		contentType: contentTypeFor(key, contentType),
		uploadedAt: new Date().toISOString(),
	});
	return { path: objectPath, etag, size: bytes.length, url: s3ObjectUrl(b, bucket, key) };
}

/** Read an object stored in the built-in store by bucket and key; undefined when it is absent. */
export async function readS3Bytes(bucket: string, key: string): Promise<Buffer | undefined> {
	try {
		return await readFile(objectPathFor(bucket, key));
	} catch {
		return undefined;
	}
}

/** Bucket names that exist on disk. */
export async function listS3Buckets(): Promise<string[]> {
	const root = s3Root();
	if (!existsSync(root)) return [];
	const entries = await readdir(root, { withFileTypes: true });
	return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

/** Delete objects older than the TTL (and buckets left empty); runs at bridge start. */
export async function pruneS3Store(config: S3Config): Promise<number> {
	const { ttlDays: days } = resolveS3Limits(config);
	if (days <= 0) return 0;
	const cutoff = Date.now() - days * 86_400_000;
	let removed = 0;
	for (const bucket of await listS3Buckets()) {
		const dir = bucketDir(bucket);
		async function walk(current: string): Promise<void> {
			for (const entry of await readdir(current, { withFileTypes: true })) {
				const full = join(current, entry.name);
				if (entry.isDirectory()) {
					await walk(full);
					const left = await readdir(full);
					if (!left.length) await rm(full, { recursive: true, force: true });
					continue;
				}
				const info = await stat(full);
				if (info.mtimeMs < cutoff) {
					await rm(full, { force: true });
					removed += 1;
				}
			}
		}
		await walk(dir);
		const left = await readdir(dir);
		if (!left.length) await rm(dir, { recursive: true, force: true });
	}
	return removed;
}

/** What `GET /api/s3/config` shows (bridge-authenticated): settings, endpoint, buckets. */
export async function s3PublicConfig(b: S3Host) {
	const credentials = resolveS3Credentials(b.s3Config);
	const { maxBytes, ttlDays } = resolveS3Limits(b.s3Config);
	const buckets = await listS3Buckets();
	const up = b.s3Config.upstream;
	return {
		enabled: b.s3Config.enabled,
		modelUrls: b.s3Config.modelUrls === true,
		endpointLocal: `http://127.0.0.1:${b.port}`,
		endpointPublic: b.publicUrls.get(b.port) ?? "",
		accessKey: credentials.accessKey,
		hasSecret: Boolean(credentials.secretKey),
		secretFromEnv: credentials.source === "env",
		maxMb: Math.max(1, Math.round(maxBytes / 1024 / 1024)),
		ttlDays,
		buckets,
		upstream: up ? {
			endpoint: up.endpoint,
			bucket: up.bucket,
			region: up.region,
			accessKey: up.accessKey,
			hasSecret: Boolean(up.secretKey),
			publicBase: up.publicBase || `${up.endpoint}/${up.bucket}`,
			active: Boolean(resolveUpstream(b.s3Config)),
		} : null,
	};
}
