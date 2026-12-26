/**
 * secrets-guard's scan: every pattern, reading diffs, and repositories whose
 * config tries to hide content or run something. Offline: no Pi, no Claude
 * Code. Hostile "programs" only create a marker file in a temporary directory.
 * Run: node --experimental-strip-types --test scripts/secrets-scan.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { scanCommits, scanForSecrets } from "../lib/secrets-scan.ts";
import { commitScans } from "../lib/shell-command.ts";
import { tempDir } from "./temp-dirs.mjs";

/** Fake values, assembled here so that this file does not match the patterns itself. */
const fake = (...parts: string[]) => parts.join("");
const KEY = fake("sk-", "proj-AbC123def456GHI789jkl012");

const diff = (...lines: string[]) =>
	["diff --git a/conf/x.env b/conf/x.env", "--- a/conf/x.env", "+++ b/conf/x.env", "@@ -0,0 +1 @@", ...lines].join("\n");

test("every pattern catches its credential, and only on added lines", () => {
	const samples: [string, string][] = [
		["password", fake("pass", "word: hunter2hunter2")],
		["API key", fake("api", "_key = abcdef123456")],
		["secret key", fake("secret", "_key: abcdef123456")],
		["secret key", fake("aws_secret", "-access=abcdef123456")],
		["access token", fake("access", "_token: abcdef123456")],
		...["", "RSA ", "EC ", "OPENSSH "].map((kind): [string, string] => ["private key (PEM block)", fake("-----BEGIN ", kind, "PRIVATE KEY-----")]),
		["GitHub personal access token (ghp_...)", fake("ghp", "_", "a1B2".repeat(9))],
		["API key (sk-...)", KEY],
		["Slack bot token (xoxb-...)", fake("xoxb", "-123-456-abc")],
		["AWS access key ID (AKIA...)", fake("AK", "IA", "ABCDEFGH12345678")],
	];
	for (const [label, text] of samples) {
		const line = label === "secret key" ? text.replace(/^aws_/, "") : text;
		assert.deepEqual(scanForSecrets(diff(`+${line}`)).map((h) => [h.label, h.file]), [[label, "conf/x.env"]], text);
		assert.deepEqual(scanForSecrets(diff(`-${line}`)), [], `removed: ${text}`);
	}
	for (const text of ["password: your-password-here", "api_key: changeme-please", "sk-some-long-identifier-name", "the password is asked for"]) {
		assert.deepEqual(scanForSecrets(diff(`+${text}`)), [], text);
	}
});

test("a long run of sk- does not slow the scan, and real key shapes still match", () => {
	const started = Date.now();
	assert.deepEqual(scanForSecrets(diff(`+${"sk-".repeat(100_000)}`)), []);
	assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
	const body = "aZ3_kLm9-QrStUvWx0".repeat(9); // 162 characters, the longest shape in use
	for (const key of [fake("sk-", body.slice(0, 22)), fake("sk-", "ant-api03-", body.slice(0, 95)), fake("sk-", "svcacct-", body), fake("sk-", "abcdefghijklmnopqrs1")]) {
		assert.equal(scanForSecrets(diff(`+KEY=${key}`)).length, 1, key);
	}
});

test("a broken config value is not repeated in the failure", async () => {
	const { dir, git } = repo({ a: "a\n" });
	git("config", "core.fileMode", "do-not-print");
	const { failed } = await scan("git commit -m x", dir);
	assert.match(failed ?? "", /config value/);
	assert.doesNotMatch(failed ?? "", /do-not-print/);
});

test("an added line starting with ++ is content, not a file name", () => {
	const hits = scanForSecrets(diff(`+++ ${KEY}`, "+x"));
	assert.equal(hits.length, 1);
	assert.equal(hits[0].file, "conf/x.env");
	// and it does not rename the file for the hits after it
	assert.equal(scanForSecrets(diff("+++ other", `+${KEY}`))[0].file, "conf/x.env");
	// both columns of a merge diff
	assert.equal(scanForSecrets(["diff --cc f", "+++ b/f", "@@@ -1,1 -1,1 +1,2 @@@", ` +${KEY}`].join("\n")).length, 1);
});

function repo(files: Record<string, string>) {
	const dir = tempDir("zk-scan-");
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: dir, stdio: "pipe" });
	const write = (list: Record<string, string>) => {
		for (const [file, text] of Object.entries(list)) {
			mkdirSync(join(dir, file, ".."), { recursive: true });
			writeFileSync(join(dir, file), text);
		}
	};
	git("init", "-q", "-b", "main");
	write(files);
	git("add", ".");
	git("commit", "-qm", "init");
	return { dir, git, write };
}
const scan = (command: string, cwd: string) => scanCommits(commitScans(command, cwd));

test("config and attributes cannot hide content", async () => {
	const { dir, git, write } = repo({ ".gitattributes": "hidden.env -diff\n", "sub/x": "x\n", "hidden.env": "a\n", "nul.env": "a\n" });
	for (const [key, value] of [["diff.relative", "true"], ["color.ui", "always"], ["diff.noprefix", "true"]]) git("config", key, value);
	write({ "hidden.env": `${KEY}\n`, "nul.env": `\0\n${KEY}\n` });
	const files = async (command: string, cwd = dir) => (await scan(command, cwd)).hits.map((h) => h.file).sort();
	assert.deepEqual(await files("git commit -am x"), ["hidden.env", "nul.env"]);
	assert.deepEqual(await files("git commit -am x", join(dir, "sub")), ["hidden.env", "nul.env"]);
	git("add", ".");
	assert.deepEqual(await files("git commit -m x"), ["hidden.env", "nul.env"]);
	assert.deepEqual(await files("git commit -m x", join(dir, "sub")), ["hidden.env", "nul.env"], "diff.relative from a subdirectory");
});

test("nothing the repository configures is started", async () => {
	const { dir, git, write } = repo({ ".gitattributes": "*.env filter=evil diff=evil\n", "a.env": "a\n", "b.env": "b\n", "same.txt": "s\n" });
	const marks = tempDir("zk-marks-");
	const mark = (name: string) => `touch '${marks}/${name}'; cat`;
	write({ "a.env": `${KEY}\n`, "b.env": `${KEY}\n` });
	git("add", "a.env");
	git("config", "filter.evil.clean", mark("clean"));
	git("config", "filter.evil.process", mark("process"));
	git("config", "filter.evil.required", "true");
	git("config", "diff.evil.textconv", mark("textconv"));
	git("config", "diff.evil.command", mark("command"));
	git("config", "diff.external", mark("external"));
	git("config", "core.fsmonitor", mark("fsmonitor"));
	const hook = join(dir, ".git", "hooks", "post-index-change");
	mkdirSync(join(hook, ".."), { recursive: true });
	writeFileSync(hook, `#!/bin/sh\ntouch '${marks}/hook'\n`);
	chmodSync(hook, 0o755);
	utimesSync(join(dir, "same.txt"), 1, 1); // touched, not changed: git would refresh the index and run the hook
	const { hits, failed } = await scan("git add -A && git commit -am x", dir);
	assert.equal(failed, undefined);
	assert.deepEqual([...new Set(hits.map((h) => h.file))].sort(), ["a.env", "b.env"]);
	assert.deepEqual(readdirSync(marks), []);
});

test("a missing object is not fetched, and the scan says it failed", async () => {
	const { dir, git, write } = repo({ "a.env": "a\n" });
	const marker = join(tempDir("zk-marks-"), "ran");
	const blob = String(execFileSync("git", ["rev-parse", "HEAD:a.env"], { cwd: dir })).trim();
	write({ "a.env": "b\n" });
	git("add", "a.env");
	git("config", "core.repositoryformatversion", "1");
	git("config", "extensions.partialClone", "origin");
	git("config", "remote.origin.url", dir);
	git("config", "remote.origin.promisor", "true");
	git("config", "remote.origin.uploadpack", `touch '${marker}'; false`);
	rmSync(join(dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
	const { hits, failed } = await scan("git commit -m x", dir);
	assert.deepEqual(hits, []);
	assert.ok(failed, "a diff git cannot make is a failure, not an empty diff");
	assert.equal(existsSync(marker), false);
});

test("no repository and no directory are not failures; a broken repository is", async () => {
	const plain = tempDir("zk-plain-");
	assert.deepEqual(await scan("git add . && git commit -m x", plain), { hits: [], guessed: [], failed: undefined });
	assert.deepEqual(await scan("git commit -m x", join(plain, "nowhere")), { hits: [], guessed: [], failed: undefined });
	const { dir } = repo({ a: "a\n" });
	writeFileSync(join(dir, ".git", "index"), "garbage");
	assert.ok((await scan("git commit -m x", dir)).failed);
});

test("commitScans: what each form takes from the working tree", () => {
	const paths = (command: string) => commitScans(command, "/r").map(({ dir, paths: p, untracked, guess }) => [dir, p?.join(" ") ?? "staged", untracked ?? ""].join("|") + (guess ? "?" : ""));
	assert.deepEqual(paths("git commit -m 'a b'"), ["/r|staged|"]);
	assert.deepEqual(paths("git commit -ma"), ["/r|staged|"], "-m with an attached message is not -a");
	assert.deepEqual(paths("git commit -sam x"), ["/r|staged|", "/r|:/|"]);
	assert.deepEqual(paths("git commit --author 'A B' --amend"), ["/r|staged|"]);
	assert.deepEqual(paths("git commit -m x a b"), ["/r|staged|", "/r|a b|"]);
	assert.deepEqual(paths("git add -u && git commit"), ["/r|:/|", "/r|staged|"]);
	assert.deepEqual(paths("git -C s add a -- -b && git -C s commit"), ["/r/s|a -b|unignored", "/r/s|staged|"]);
	assert.deepEqual(paths("git add -Af . && git commit"), ["/r|.|ignored", "/r|staged|"]);
	assert.deepEqual(paths("git add ~/x && git commit"), ["/r|:/|unignored?", "/r|staged|"]);
	assert.deepEqual(paths('git add a "$F" && git commit'), ["/r|a|unignored", "/r|:/|unignored?", "/r|staged|"]);
	assert.deepEqual(paths("git add -A && git commit"), ["/r|:/|unignored", "/r|staged|"]);
	assert.deepEqual(paths("git commit && git add x"), ["/r|staged|"]);
	assert.deepEqual(paths("git add x"), []);
});
