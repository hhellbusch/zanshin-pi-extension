/**
 * ci-install.mjs
 *
 * Installs the devDependencies on a CI runner: no install scripts, and no
 * package version (indirect ones too) published less than 7 days ago, so a
 * hijacked release has time to be found first.
 *
 * Pi is pinned to its latest release, which is often younger than that. Then
 * CI uses the newest release that is old enough and says so in a warning: it
 * rewrites the pin in the runner's copy of package.json, so that `npm test`
 * and its pin check run unchanged. The real pin is tested once it is 7 days
 * old, and by `npm test` on a machine that has it (`npm run link-pi`).
 *
 * Usage, in GitHub Actions only: node scripts/ci-install.mjs
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MIN_AGE_DAYS = 7;
const PKG = "@earendil-works/pi-coding-agent";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = join(root, "package.json");

function fail(msg) {
	console.error(`ci-install: ${msg}`);
	process.exit(1);
}

if (process.env.GITHUB_ACTIONS !== "true") fail("this may rewrite package.json, so it runs in GitHub Actions only");

const cutoff = new Date(Date.now() - MIN_AGE_DAYS * 24 * 60 * 60 * 1000);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const pinned = manifest.devDependencies?.[PKG];
const { time, versions } = JSON.parse(
	execFileSync("npm", ["view", PKG, "time", "versions", "--json"], { encoding: "utf8", maxBuffer: 1 << 26 }),
);
if (!versions.includes(pinned)) fail(`devDependencies["${PKG}"] is ${pinned}, which is not a published version`);

const oldEnough = (version) => new Date(time[version]) <= cutoff;
if (oldEnough(pinned)) {
	console.log(`ci-install: ${PKG}@${pinned} (published ${time[pinned]})`);
} else {
	const byVersion = (a, b) => a.localeCompare(b, "en", { numeric: true });
	const fallback = versions.filter((v) => /^\d+\.\d+\.\d+$/.test(v) && oldEnough(v)).sort(byVersion).at(-1);
	if (!fallback) fail(`no release of ${PKG} is ${MIN_AGE_DAYS} days old`);
	manifest.devDependencies[PKG] = fallback;
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
	console.log(
		`::warning title=Not tested with the pinned Pi::Pi ${pinned} was published ${time[pinned]}, ` +
			`less than ${MIN_AGE_DAYS} days ago. This run uses Pi ${fallback} instead.`,
	);
}

execFileSync(
	"npm",
	["install", "--ignore-scripts", "--no-package-lock", "--no-audit", "--no-fund", `--before=${cutoff.toISOString()}`],
	{ cwd: root, stdio: "inherit" },
);
