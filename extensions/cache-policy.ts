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
import { mkdirSync } from "node:fs";
import { sweepCacheTmp } from "./cache/temporary.ts";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "nife-coding-agent";

/** The cache tmp beside the agent directory: `~/.nife/cache/tmp`, shared by uploads and askpass. */
const CACHE_TMP = join(dirname(getAgentDir()), "cache", "tmp");

export default function cachePolicy(api: ExtensionAPI): void {
	// Point the whole process tree at the cache temp before anything spawns: os.tmpdir(),
	// child processes and the standard variables all follow from here.
	try {
		mkdirSync(CACHE_TMP, { recursive: true });
	} catch {
		return; // Leave the original temp environment usable.
	}
	process.env.TMPDIR = CACHE_TMP;
	process.env.TEMP = CACHE_TMP;
	process.env.TMP = CACHE_TMP;

	api.on("session_start", () => {
		void sweepCacheTmp(CACHE_TMP);
	});

	api.on("before_agent_start", (event) => ({
		systemPrompt: `${event.systemPrompt}\n\nTEMPORARY FILES: scratch you generate - test scripts, probe files, intermediate data - must be created under ${CACHE_TMP} (TMPDIR/TEMP/TMP point there; use that absolute path with the write tool, or $TMPDIR in a shell). Never put scratch in /tmp, /temp, the OS temp directory, or inside the project. Delete scratch files when you are done with them.`,
	}));
}