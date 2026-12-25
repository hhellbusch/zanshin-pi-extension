/**
 * validate-extensions.mjs
 *
 * Loads every file in extensions/ through Pi's own extension loader
 * (discoverAndLoadExtensions from the pinned @earendil-works/pi-coding-agent),
 * so module aliases, jiti settings and factory validation match what Pi does
 * on /reload. Each file loads alone against an empty cwd and agent dir, so
 * your global and project extensions are not pulled in.
 *
 * Also catches utility modules that leaked into extensions/ (no default
 * factory), the failure that prompted this script.
 *
 * Usage: node scripts/validate-extensions.mjs
 * Exit code 0 on success, 1 if any extension fails to load.
 * Pi comes from node_modules (`npm run link-pi` or `npm install`) or PI_MODULE.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extensionsDir = join(root, "extensions");
const piDir = process.env.PI_MODULE
	? resolve(process.env.PI_MODULE)
	: join(root, "node_modules", "@earendil-works", "pi-coding-agent");

let pi;
let piVersion;
try {
	piVersion = JSON.parse(readFileSync(join(piDir, "package.json"), "utf8")).version;
	pi = await import(pathToFileURL(join(piDir, "dist", "index.js")).href);
} catch (err) {
	console.error(`\n  Pi not found at ${piDir}: ${err instanceof Error ? err.message : err}`);
	console.error("  Run `npm run link-pi` (offline) or `npm install`, or set PI_MODULE.\n");
	process.exit(1);
}

const files = readdirSync(extensionsDir)
	.filter((f) => f.endsWith(".ts") || f.endsWith(".js"))
	.sort();
if (files.length === 0) {
	console.error("No extension files found in extensions/");
	process.exit(1);
}

console.log(`\nValidating ${files.length} extension(s) with pi ${piVersion}\n`);

const scratch = mkdtempSync(join(tmpdir(), "zanshin-validate-"));
const failures = [];
try {
	for (const file of files) {
		const cwd = mkdtempSync(join(scratch, "cwd-"));
		const agentDir = mkdtempSync(join(scratch, "agent-"));
		const result = await pi.discoverAndLoadExtensions([join(extensionsDir, file)], cwd, agentDir);
		const problems = [
			...result.errors.map((e) => e.error),
			...(result.warnings ?? []).map((w) => `warning: ${w.warning}`),
		];
		if (result.extensions.length !== 1 && problems.length === 0) {
			problems.push(`loaded ${result.extensions.length} extensions, expected 1`);
		}
		if (problems.length > 0) {
			const reason = problems.map((p) => p.split("\n")[0].slice(0, 160)).join("; ");
			console.error(`  FAIL  ${file}  --  ${reason}`);
			failures.push({ file, reason });
			continue;
		}
		const ext = result.extensions[0];
		const events = [...ext.handlers.keys()].join(", ");
		const commands = ext.commands.size > 0 ? `; ${ext.commands.size} command(s)` : "";
		console.log(`  ok    ${file}  (${events}${commands})`);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n  ${files.length - failures.length} passed  /  ${failures.length} failed\n`);
if (failures.length > 0) {
	console.error("Fix the above before pushing -- Pi will report these same errors on /reload.\n");
	process.exit(1);
}
