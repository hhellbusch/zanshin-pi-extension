/** Temporary directories for the test files, removed when the test process ends, also after a failure. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made = [];
process.on("exit", () => {
	for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** Mark `dir` for removal, and return it. */
export function removeAtExit(dir) {
	made.push(dir);
	return dir;
}

/** A new directory `<base>/<prefix>XXXXXX`. */
export const tempDir = (prefix, base = tmpdir()) => removeAtExit(mkdtempSync(join(base, prefix)));
