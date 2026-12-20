import { readdir, lstat, rm } from "node:fs/promises";
import { join } from "node:path";

// Only these two directory formats are allocated by this extension. A number
// at the start of an unrelated file name says nothing about its owner.
export function ownerPid(name: string): number | undefined {
	const match = /^(?:(\d+)-[a-f0-9]{8}|askpass-(\d+)-[a-zA-Z0-9]{6})$/.exec(name);
	const pid = Number(match?.[1] ?? match?.[2]);
	return Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff ? pid : undefined;
}

export function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// Permission errors do not establish that the owner exited.
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

const sweeps = new Map<string, Promise<void>>();
export function sweepCacheTmp(root: string): Promise<void> {
	const pending = sweeps.get(root);
	if (pending) return pending;
	const job = sweep(root).finally(() => sweeps.delete(root));
	sweeps.set(root, job);
	return job;
}

async function sweep(root: string): Promise<void> {
	const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
	const cutoff = Date.now() - 86400000;
	for (const entry of entries) {
		const path = join(root, entry.name);
		const pid = entry.isDirectory() ? ownerPid(entry.name) : undefined;
		try {
			if (pid === undefined ? (await lstat(path)).mtimeMs >= cutoff : pidAlive(pid)) continue;
			await rm(path, { recursive: true, force: true });
		} catch {
			// Another process can remove its own files while we scan.
		}
	}
}
