/** Temporary directories for the test files, removed when the test process ends, also after a failure. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made = [];
process.on("exit", () => {
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** A new directory `<base>/<prefix>XXXXXX`. */
export function tempDir(prefix, base = tmpdir()) {
	const dir = mkdtempSync(join(base, prefix));
	made.push(dir);
	return dir;
}
