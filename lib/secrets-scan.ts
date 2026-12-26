/**
 * secrets-scan.ts
 *
 * Credential patterns and the scan behind secrets-guard. One copy for both
 * harnesses: extensions/secrets-guard.ts (pi) and hooks/guard.mjs (Claude
 * Code). Where to look comes from commitScans in shell-command.ts.
 *
 * The scan runs before anyone approved the command, in a directory the command
 * names, so git must not start anything that repository's config asks for
 * (see runGit). It uses execFile, not pi.exec: pi.exec cannot set the
 * environment, and both harnesses need the same call.
 *
 * No relative imports here, so node can load this file with type stripping.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { resolve } from "node:path";

interface SecretsPattern {
	pattern: RegExp;
	label: string;
}

/**
 * Patterns that indicate credential material in staged content.
 * Tuned to minimize false positives in infrastructure and config files.
 * All patterns require a non-trivial value (not placeholder strings like
 * "your-password-here" or empty quotes).
 */
const SECRETS_PATTERNS: SecretsPattern[] = [
	{
		// password: "realvalue" or password=realvalue (8+ chars, not a placeholder)
		pattern: /\bpassword\s*[:=]\s*["']?(?!your[-_]|changeme|placeholder|example)[^\s"'\n]{8,}/i,
		label: "password",
	},
	{
		pattern: /\bapi[_-]?key\s*[:=]\s*["']?(?!your[-_]|changeme|placeholder)[^\s"'\n]{10,}/i,
		label: "API key",
	},
	{
		pattern: /\bsecret[_-]?(?:key|access)\s*[:=]\s*["']?(?!your[-_]|changeme|placeholder)[^\s"'\n]{10,}/i,
		label: "secret key",
	},
	{
		pattern: /\baccess[_-]?token\s*[:=]\s*["']?(?!your[-_]|changeme|placeholder)[^\s"'\n]{10,}/i,
		label: "access token",
	},
	// PEM private keys
	{
		pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
		label: "private key (PEM block)",
	},
	// GitHub PAT format: ghp_ followed by 36 alphanumeric chars
	{
		pattern: /ghp_[a-zA-Z0-9]{36}/,
		label: "GitHub personal access token (ghp_...)",
	},
	// sk- keys: OpenAI (sk-..., sk-proj-..., sk-svcacct-...), Anthropic
	// (sk-ant-api03-...), and LiteLLM virtual keys (sk- plus 22 url-safe chars).
	// The lookahead wants a digit or capital so kebab-case words like
	// sk-some-long-identifier-name don't match. Both counts are bounded: without
	// that, a long run of "sk-sk-sk-..." takes quadratic time.
	{
		pattern: /\bsk-(?=[A-Za-z0-9_-]{0,200}[0-9A-Z])[A-Za-z0-9_-]{20}/,
		label: "API key (sk-...)",
	},
	// Slack bot token
	{
		pattern: /xoxb-[0-9]+-[0-9]+-[a-zA-Z0-9]+/,
		label: "Slack bot token (xoxb-...)",
	},
	// AWS access key IDs are 20 uppercase alphanumeric chars starting with AKIA
	{
		pattern: /AKIA[0-9A-Z]{16}/,
		label: "AWS access key ID (AKIA...)",
	},
];

export interface SecretsHit {
	label: string;
	/** The added line, cut to 60 characters. It holds the credential: show it only where the pi guard always has. */
	line: string;
	/** Path of the staged file, as the diff header gives it. */
	file: string;
}

function hitIn(line: string, file: string): SecretsHit | null {
	for (const { pattern, label } of SECRETS_PATTERNS) {
		if (pattern.test(line)) return { label, line: line.length > 60 ? `${line.slice(0, 60)}...` : line, file };
	}
	return null;
}

/** Credential-looking added lines in a unified diff, at most one hit per line. */
export function scanForSecrets(diff: string): SecretsHit[] {
	const hits: SecretsHit[] = [];
	let file = "";
	let header = false; // between "diff --git" and the first "@@", where "+++ " names the file
	let combined = false; // a merge in progress: two columns of +/-

	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --")) {
			header = true;
			file = "";
		} else if (line.startsWith("@@")) {
			header = false;
			combined = line.startsWith("@@@");
		} else if (header) {
			if (line.startsWith("+++ ")) file = line.slice(4).replace(/^"?b\//, "").replace(/["\t]*$/, "");
		} else if (line.startsWith("+") || (combined && line[1] === "+")) {
			const hit = hitIn(line, file);
			if (hit) hits.push(hit);
		}
	}

	return hits;
}

// -- Before a commit -----------------------------------------------------------

/** All git calls and file reads of one scan together, in ms. Past it the scan gives up, and the guard asks. */
const BUDGET_MS = 6000;
/** Most bytes of untracked files one scan reads. */
const UNTRACKED_LIMIT = 100 * 2 ** 20;

interface GitResult {
	/** Exit code; -1 when git did not run to its end. */
	code: number;
	stdout: string;
	/** One line on what went wrong. */
	error: string;
}

/**
 * Run git without letting the repository's config start a program: no
 * fsmonitor, hooks, external diff, textconv or submodule status, and no
 * fetching of missing objects (GIT_NO_LAZY_FETCH, and for a git too old to
 * know it, no transport at all).
 */
function runGit(args: string[], cwd: string, deadline: number, env: Record<string, string> = {}): Promise<GitResult> {
	const safe = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "diff.autoRefreshIndex=false", "-c", "core.quotePath=false"];
	return new Promise((done) => {
		execFile(
			"git",
			[...safe, ...args],
			{
				cwd,
				env: { ...process.env, LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none", GIT_OPTIONAL_LOCKS: "0", ...env },
				maxBuffer: 2 ** 28,
				timeout: Math.max(1, deadline - Date.now()),
			},
			(err, stdout, stderr) => {
				const code = err ? (typeof err.code === "number" ? err.code : -1) : 0;
				const cause = err?.killed ? "git took too long" : stderr.trim().split("\n")[0] || err?.message || "";
				done({ code, stdout, error: cause.replace(/(config value ').*?(?=' for '|$)/, "$1...").slice(0, 200) });
			},
		);
	});
}

/** The diff as text, whatever the repository's config or attributes say about it. */
const DIFF = [
	"diff", "--unified=0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "--text",
	"--submodule=short", "--ignore-submodules=all", "--src-prefix=a/", "--dst-prefix=b/",
];

/** Comparing working-tree files runs the repository's clean filters. This turns each one off. */
async function filtersOff(cwd: string, deadline: number): Promise<Record<string, string>> {
	const { stdout } = await runGit(["config", "-z", "--name-only", "--get-regexp", "^filter\\."], cwd, deadline);
	const names = new Set(stdout.split("\0").filter(Boolean).map((key) => key.slice(0, key.lastIndexOf("."))));
	const entries = [...names].flatMap((n) => [[`${n}.clean`, ""], [`${n}.process`, ""], [`${n}.required`, "false"]]);
	const first = Number(process.env.GIT_CONFIG_COUNT) || 0; // keep what the caller's environment sets
	const env: Record<string, string> = { GIT_CONFIG_COUNT: String(first + entries.length) };
	entries.forEach(([key, value], k) => {
		env[`GIT_CONFIG_KEY_${first + k}`] = key;
		env[`GIT_CONFIG_VALUE_${first + k}`] = value;
	});
	return env;
}

/** Hits in files git does not track yet: all their lines are new. */
async function scanFiles(names: string[], dir: string, deadline: number): Promise<SecretsHit[]> {
	const hits: SecretsHit[] = [];
	let bytes = 0;
	for (const name of names) {
		const path = resolve(dir, name);
		const info = await lstat(path).catch(() => null);
		if (!info?.isFile()) continue; // gone, a symlink, a nested repository, a pipe
		bytes += info.size;
		if (bytes > UNTRACKED_LIMIT || Date.now() > deadline) throw new Error("too many new files to read in time");
		for (const line of (await readFile(path, "utf8")).split("\n")) {
			const hit = hitIn(line, name);
			if (hit) hits.push(hit);
		}
	}
	return hits;
}

/** The fields of CommitScan (shell-command.ts) used here. */
interface Scan {
	dir: string;
	paths?: string[];
	untracked?: "unignored" | "ignored";
	guess?: boolean;
}

async function scanOne({ dir, paths, untracked }: Scan, deadline: number): Promise<SecretsHit[]> {
	const git = async (args: string[], env?: Record<string, string>): Promise<string> => {
		const { code, stdout, error } = await runGit(args, dir, deadline, env);
		if (code !== 0) throw new Error(error || `git exited with ${code}`);
		return stdout;
	};
	if (!paths) return scanForSecrets(await git([...DIFF, "--cached"]));
	const [changed, added] = await Promise.all([
		filtersOff(dir, deadline).then((env) => git([...DIFF, "--", ...paths], env)),
		untracked
			? git(["ls-files", "--others", ...(untracked === "ignored" ? [] : ["--exclude-standard"]), "-z", "--", ...paths])
			: "",
	]);
	return [...scanForSecrets(changed), ...(await scanFiles(added.split("\0").filter(Boolean), dir, deadline))];
}

/**
 * Look in every place `scans` names. `guessed` holds the hits from places that
 * may not be part of the commit; the caller must ask about them. `failed` says why a place could not be
 * read; the caller must then ask. A directory that is missing or not in a
 * repository is no failure: nothing can be committed there.
 */
export async function scanCommits(scans: Scan[]): Promise<{ hits: SecretsHit[]; guessed: SecretsHit[]; failed?: string }> {
	const deadline = Date.now() + BUDGET_MS;
	let failed: string | undefined;
	const hits: SecretsHit[] = [];
	const guessed: SecretsHit[] = [];
	await Promise.all(
		scans
			.filter(({ dir }) => existsSync(dir))
			.map(async (scan) => {
				try {
					(scan.guess ? guessed : hits).push(...(await scanOne(scan, deadline)));
				} catch (err) {
					const repo = await runGit(["rev-parse", "--git-dir"], scan.dir, Math.max(deadline, Date.now() + 500));
					if (!/not a git repository/i.test(repo.error)) failed = err instanceof Error ? err.message : String(err);
				}
			}),
	);
	return { hits, guessed, failed };
}
