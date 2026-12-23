// The bridge this page talks to. Requests stay relative to the page, never to the origin: the same
// build is served from 127.0.0.1 and from a tunnel prefix (/t/<id>/). In link-token mode the token
// rides along as a query parameter; with an access password set the URL is clean and the login
// cookie carries access instead (the empty t= below is simply ignored).
export const token = new URLSearchParams(location.search).get("t") ?? "";
export const base = location.pathname.replace(/\/(?:index\.html)?$/, "");

const nativeFetch = globalThis.fetch.bind(globalThis);

/**
 * A 401 has two faces: a stale ?t= link (token mode) or a browser without the login cookie
 * (password mode). The probe names the mode; in password mode the way back is the login page at
 * the root, so send the reader there instead of leaving a dead page behind. Token mode answers
 * false: the caller keeps its own "stale link" message. The probe itself never goes through the
 * wrapper below, so a failing bridge cannot turn this into a loop.
 */
let gateRedirecting = false;
export async function passwordGate() {
	if (gateRedirecting) return true;
	try {
		const probe = await nativeFetch(`${base}/api/ping`);
		if (probe.ok && (await probe.json())?.auth === "password") {
			gateRedirecting = true;
			location.replace(`${base}/`);
			return true;
		}
	} catch {
		// the bridge is unreachable: the retry loop will say so
	}
	return false;
}

/**
 * Every API answer passes through here: once the session is gone - logged out in another window,
 * password changed, expired - the first 401 hands the reader back to the login page instead of
 * letting clicks die on error toasts. The response still reaches its caller untouched.
 */
globalThis.fetch = async (...args) => {
	const response = await nativeFetch(...args);
	if (response.status === 401) void passwordGate();
	return response;
};

/**
 * Session the page is looking at. "host" is the terminal's own session; anything else is a
 * background runtime the bridge keeps alive while the reader moves between conversations. Every
 * per-session call names it, so switching a view never stops a turn.
 */
let sid = sessionStorage.getItem("nife-webui.sid") || "host";
let sessionPath = sessionStorage.getItem("nife-webui.sid-path") || "";
export const sessionSid = () => sid;
/** Where the sid points, so a reload (or a bridge restart) can open the same conversation again. */
export const sessionFile = () => sessionPath;
export const setSessionSid = (value, file) => {
	sid = typeof value === "string" && value ? value : "host";
	sessionPath = typeof file === "string" ? file : "";
	if (sid === "host") sessionStorage.removeItem("nife-webui.sid");
	else sessionStorage.setItem("nife-webui.sid", sid);
	if (sessionPath) sessionStorage.setItem("nife-webui.sid-path", sessionPath);
	else sessionStorage.removeItem("nife-webui.sid-path");
};

export const api = (path, target = sid) =>
	`${base}/api/${path}${path.includes("?") ? "&" : "?"}t=${encodeURIComponent(token)}&sid=${encodeURIComponent(target)}`;

/**
 * Bytes -> a file in nife's temp upload dir. XHR instead of fetch so a chip can show progress.
 * Shared by the composer and the inline prompt editor, which both accept dropped files.
 */
export function uploadFile(file, onProgress, sid) {
	return new Promise((resolve, reject) => {
		const request = new XMLHttpRequest();
		request.open("POST", api("upload", sid));
		request.setRequestHeader("x-file-name", encodeURIComponent(file.name || "file"));
		request.upload.onprogress = (event) => {
			if (event.lengthComputable) onProgress(event.loaded / event.total);
		};
		request.onload = () => {
			if (request.status === 401) void passwordGate();
			if (request.status < 200 || request.status >= 300) {
				reject(new Error((request.responseText || `upload failed (${request.status})`).slice(0, 200)));
				return;
			}
			try {
				resolve(JSON.parse(request.responseText));
			} catch {
				reject(new Error("bad upload response"));
			}
		};
		request.onerror = () => reject(new Error("upload failed"));
		request.send(file);
	});
}
