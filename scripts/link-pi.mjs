/**
 * link-pi.mjs
 *
 * Type-checks and the extension validator must run against the Pi release
 * this package supports (the devDependency pin), not whatever copy happens
 * to sit in node_modules. A stale untracked 0.85 copy once meant
 * `npm run check` was not checking the Pi actually in use.
 *
 *   node scripts/link-pi.mjs           Link node_modules/@earendil-works/pi-coding-agent
 *                                      to the managed Pi install (offline; no npm).
 *   node scripts/link-pi.mjs --verify  Fail unless the resolved Pi matches the pin.
 *
 * The managed install is ~/.pi/agent/install/releases/<current-version>/
 * (PI_CODING_AGENT_DIR overrides ~/.pi/agent). Set PI_MODULE to point at a
 * different pi-coding-agent directory. `npm install` (network) also works:
 * it installs the pinned version from the registry.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PKG = "@earendil-works/pi-coding-agent";
const linkPath = join(root, "node_modules", PKG);
const pinned = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).devDependencies?.[PKG];

const versionAt = (dir) => {
	try {
		return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
	} catch {
		return undefined;
	}
};

function fail(msg) {
	console.error(`link-pi: ${msg}`);
	process.exit(1);
}

if (!pinned) fail(`package.json has no devDependencies["${PKG}"] pin`);

if (process.argv.includes("--verify")) {
	const found = versionAt(linkPath);
	if (!found) fail(`${PKG} is not in node_modules. Run \`npm run link-pi\` (offline) or \`npm install\`.`);
	if (found !== pinned) {
		fail(
			`node_modules has ${PKG}@${found}, package.json pins ${pinned}. ` +
				"Run `npm run link-pi`, or bump the pin if Pi was upgraded.",
		);
	}
	console.log(`link-pi: ${PKG}@${found} matches the pin`);
	process.exit(0);
}

function managedInstall() {
	if (process.env.PI_MODULE) return resolve(process.env.PI_MODULE);
	const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	const versionFile = join(agentDir, "install", "current-version");
	if (!existsSync(versionFile)) fail(`no managed Pi install (${versionFile} missing). Set PI_MODULE.`);
	const version = readFileSync(versionFile, "utf8").trim();
	return join(agentDir, "install", "releases", version, "node_modules", PKG);
}

const target = managedInstall();
const version = versionAt(target);
if (!version) fail(`${target} is not a ${PKG} package`);
if (version !== pinned) {
	fail(`installed Pi is ${version}, package.json pins ${pinned}. Bump the pin (latest Pi only) or point PI_MODULE at ${pinned}.`);
}

mkdirSync(dirname(linkPath), { recursive: true });
try {
	lstatSync(linkPath);
	rmSync(linkPath, { recursive: true, force: true });
} catch {
	// nothing there yet
}
symlinkSync(target, linkPath, "dir");
console.log(`link-pi: node_modules/${PKG} -> ${target} (${version})`);
