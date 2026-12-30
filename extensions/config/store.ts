import { randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const writes = new Map<string, Promise<unknown>>();

// Serialize the entire read/modify/write for each file. A failed validation
// must not block the next save. Returning the input object skips a stale update.
export function updateConfig<T extends object>(
	file: string,
	load: (file: string) => Promise<T>,
	merge: (current: T) => T,
	writeTemporary: (path: string, data: string) => Promise<void> = (path, data) =>
		writeFile(path, data, { mode: 0o600, flag: "wx" }),
): Promise<T> {
	const previous = writes.get(file);
	const job = (async () => {
		await previous?.catch(() => {});
		const current = await load(file);
		const next = merge(current);
		if (next === current) return current;
		await mkdir(dirname(file), { recursive: true });
		const temporary = `${file}.${randomUUID()}.tmp`;
		try {
			await writeTemporary(temporary, `${JSON.stringify(next, null, 2)}\n`);
			await rename(temporary, file);
		} catch (error) {
			await unlink(temporary).catch(() => {});
			throw error;
		}
		return next;
	})().finally(() => {
		if (writes.get(file) === job) writes.delete(file);
	});
	writes.set(file, job);
	return job;
}
