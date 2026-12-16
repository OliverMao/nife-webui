/**
 * nife-cache-policy: every temporary file nife generates belongs under `~/.nife/cache`.
 *
 * A request in the prompt is not a limit, so this uses two levers. When the extension loads, the
 * process's temp environment (`TMPDIR`, `TEMP`, `TMP`) is pointed at `~/.nife/cache/tmp`: from
 * then on `os.tmpdir()`, every child nife spawns and anything honouring the standard variables
 * lands in the cache instead of scattering over `/tmp` and the OS temp dir. And every turn's
 * system prompt carries one line telling the model that scratch - test scripts, probes,
 * intermediate data - goes under that directory and is removed when done, because the redirect
 * cannot catch a hard-coded `/tmp/foo.sh`.
 *
 * The cache tmp is swept at every session start. Directories a dead run left behind - webui
 * uploads (`<pid>-<token>`) and ssh askpass dirs (`askpass-<pid>-<random>`) - go at once; a live
 * pid keeps its files, and stray files with no owner to ask are kept while they are fresh (a day)
 * so a concurrent nife's temp is never taken out from under it.
 */
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "nife-coding-agent";

/** The cache tmp beside the agent directory: `~/.nife/cache/tmp`, shared by uploads and askpass. */
const CACHE_TMP = join(dirname(getAgentDir()), "cache", "tmp");
/** A stray with no pid to ask: give it a day before a start may delete it. */
const STRAY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Real process ids stay below this; a date-like name (`20261216-...`) is a stray, not an owner. */
const MAX_PLAUSIBLE_PID = 4_194_304;

/** The pid whose run owns a cache-tmp entry, or undefined when the name carries none. */
function ownerPid(name: string): number | undefined {
	const head = name.startsWith("askpass-") ? name.split("-")[1] : name.split("-")[0];
	const pid = Number(head);
	return Number.isInteger(pid) && pid > 0 && pid <= MAX_PLAUSIBLE_PID ? pid : undefined;
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Remove what dead runs left at once; remove ownerless strays only once they are a day old. */
function sweepCacheTmp(): void {
	let entries: string[];
	try {
		entries = readdirSync(CACHE_TMP);
	} catch {
		return; // nothing there yet
	}
	for (const name of entries) {
		const pid = ownerPid(name);
		if (pid !== undefined && pidAlive(pid)) continue; // this run or a concurrent one owns it
		const path = join(CACHE_TMP, name);
		try {
			if (pid === undefined && Date.now() - statSync(path).mtimeMs < STRAY_MAX_AGE_MS) continue;
			rmSync(path, { recursive: true, force: true });
		} catch {
			// vanished between listing and stat
		}
	}
}

export default function cachePolicy(api: ExtensionAPI): void {
	// Point the whole process tree at the cache temp before anything spawns: os.tmpdir(),
	// child processes and the standard variables all follow from here.
	try {
		mkdirSync(CACHE_TMP, { recursive: true });
	} catch {
		// a cache that cannot be created must not stop the session; writers cope on their own
	}
	process.env.TMPDIR = CACHE_TMP;
	process.env.TEMP = CACHE_TMP;
	process.env.TMP = CACHE_TMP;

	api.on("session_start", () => {
		sweepCacheTmp();
	});

	api.on("before_agent_start", (event) => ({
		systemPrompt: `${event.systemPrompt}\n\nTEMPORARY FILES: scratch you generate - test scripts, probe files, intermediate data - must be created under ${CACHE_TMP} (TMPDIR/TEMP/TMP point there; use that absolute path with the write tool, or $TMPDIR in a shell). Never put scratch in /tmp, /temp, the OS temp directory, or inside the project. Delete scratch files when you are done with them.`,
	}));
}