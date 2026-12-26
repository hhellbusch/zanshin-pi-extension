/**
 * The Claude Code guard hook, run the way Claude Code runs it: the command
 * strings from hooks/hooks.json, in an installed-style copy of the plugin (no
 * .git, no node_modules, a space in the path), with hook JSON on stdin.
 * Contract: https://code.claude.com/docs/en/hooks#pretooluse
 * Offline: no Claude Code, no Pi. Commands are only parsed, never run.
 * Run: node --test scripts/guard-hook.test.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { prepareCases } from "./guard-cases.mjs";
import { tempDir } from "./temp-dirs.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const box = tempDir("zk hook-");

function install(name) {
	const dir = join(box, name);
	cpSync(root, dir, { recursive: true, filter: (src) => !/[\\/](node_modules|\.git)$/.test(src) });
	return dir;
}
const plugin = install("plugin");
const { hooks } = JSON.parse(readFileSync(join(plugin, "hooks", "hooks.json"), "utf8"));
const guardHook = hooks.PreToolUse[0].hooks[0];
const checkHook = hooks.SessionStart[0].hooks[1];

/** Run a hook as Claude Code does on Linux and macOS: `sh -c`, plugin root in the environment. */
function runHook(hook, input, { dir = plugin, env = {} } = {}) {
	return new Promise((done) => {
		const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("ZANSHIN_")));
		const child = spawn("/bin/sh", ["-c", hook.command], {
			cwd: tmpdir(),
			env: { ...clean, CLAUDE_PLUGIN_ROOT: dir, ...env },
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.stdin.on("error", () => {}); // the hook may exit without reading
		child.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
		child.on("close", (code) => done({ code, stdout, stderr, json: stdout ? JSON.parse(stdout) : null }));
	});
}

/** A PreToolUse input with the fields the docs list. */
const call = (tool_name, tool_input, cwd = "/tmp") => ({
	session_id: "abc123",
	prompt_id: "550e8400-e29b-41d4-a716-446655440000",
	transcript_path: "/home/user/.claude/projects/x/transcript.jsonl",
	cwd,
	permission_mode: "default",
	hook_event_name: "PreToolUse",
	tool_name,
	tool_input,
	tool_use_id: "toolu_01ABC123",
});
const bash = (command, cwd) => call("Bash", { command, description: "x", timeout: 120000, run_in_background: false }, cwd);

const decisionOf = (r) => r.json?.hookSpecificOutput?.permissionDecision ?? "none";

/** What Claude Code accepts, narrowed to what this hook may say. */
function assertContract(r) {
	assert.equal(r.code, 0, r.stderr);
	assert.doesNotMatch(r.stdout, /"allow"|"defer"/);
	if (!r.json) return;
	const { hookSpecificOutput: out, systemMessage, ...rest } = r.json;
	assert.deepEqual(rest, {});
	if (systemMessage !== undefined) assert.equal(typeof systemMessage, "string");
	if (!out) return;
	assert.deepEqual(Object.keys(out).sort(), ["hookEventName", "permissionDecision", "permissionDecisionReason"]);
	assert.equal(out.hookEventName, "PreToolUse");
	assert.ok(["ask", "deny"].includes(out.permissionDecision));
	assert.ok(out.permissionDecisionReason.length > 0 && out.permissionDecisionReason.length < 10000);
}

/** Run `fn` over the shared table, a few at a time. */
async function overCases(fn) {
	const queue = prepareCases();
	await Promise.all(Array.from({ length: 6 }, async () => {
		for (let c = queue.shift(); c; c = queue.shift()) await fn(c);
	}));
}

test("the shared case table gives the same decisions as pi", async () => {
	await overCases(async (c) => {
		const r = await runHook(guardHook, bash(c.command, c.cwd));
		assertContract(r);
		assert.equal(decisionOf(r), c.expect, c.command);
		const reason = r.json?.hookSpecificOutput?.permissionDecisionReason ?? "";
		for (const guard of c.guards) {
			// a deny names only what must be fixed; asks behind it come up on the retry
			if (c.expect === "deny" && guard !== "secrets-guard") continue;
			assert.ok(reason.includes(`${guard}: `), `${c.command}: ${guard} not named in ${reason}`);
		}
	});
});

test("a deny names the file and the fix, and does not repeat the credential", async () => {
	const c = prepareCases().find((x) => x.expect === "deny");
	const { json } = await runHook(guardHook, bash(c.command, c.cwd));
	const reason = json.hookSpecificOutput.permissionDecisionReason;
	assert.match(reason, /API key \(sk-\.\.\.\) in conf\/app\.env/);
	assert.match(reason, /Remove them from the files, stage again/);
	assert.match(reason, /Run the fix as its own command, then commit\./);
	assert.doesNotMatch(reason, /AbC123/);
});

test("a hit in a guessed path asks, names the file, and says it may not be in the commit", async () => {
	const c = prepareCases().find((x) => x.command.startsWith('git add "$F"') && x.expect === "ask");
	const { json } = await runHook(guardHook, bash(c.command, c.cwd));
	const reason = json.hookSpecificOutput.permissionDecisionReason;
	assert.match(reason, /in tracked\.env/);
	assert.match(reason, /may not be part of this commit/);
	assert.doesNotMatch(reason, /AbC123/);
});

test("only Bash calls are looked at", async () => {
	assert.equal(hooks.PreToolUse[0].matcher, "Bash");
	for (const input of [call("Read", { file_path: "/x/rm -rf" }), call("Write", { file_path: "/x", content: "rm -rf /" })]) {
		const r = await runHook(guardHook, input);
		assert.equal(r.code, 0);
		assert.equal(r.stdout, "");
	}
});

test("an ask tells Claude what to do when nobody can answer", async () => {
	const { json } = await runHook(guardHook, bash("rm -rf build"));
	assert.match(json.hookSpecificOutput.permissionDecisionReason, /If nobody can approve this, do not look for a way around it/);
});

test("a very long unreadable command asks quickly instead of running out of memory", async () => {
	const started = Date.now();
	const r = await runHook(guardHook, bash(`sudo --no-such-option ${"rm x ".repeat(25000)}`));
	assertContract(r);
	assert.equal(decisionOf(r), "ask");
	assert.equal(decisionOf(await runHook(guardHook, bash(`sudo --no-such-option ${"word ".repeat(50000)}`))), "none");
	assert.ok(Date.now() - started < 4000);
});

// -- when the hook breaks ------------------------------------------------------

test("broken: unreadable input makes no decision and says so", async () => {
	for (const input of ["", "nope", "{", "null", "[]", { ...bash("ls"), tool_input: {} }, { ...bash("ls"), tool_input: { command: 7 } }]) {
		const r = await runHook(guardHook, input);
		assertContract(r);
		assert.equal(decisionOf(r), "none");
		assert.match(r.json.systemMessage, /was not checked/, JSON.stringify(input));
	}
});

test("broken: a crash asks about anything the guards cover, and only warns about the rest", async () => {
	const crashing = install("crashing");
	writeFileSync(join(crashing, "lib", "shell-command.ts"), 'throw new Error("boom");\n');
	const missing = install("missing");
	rmSync(join(missing, "lib"), { recursive: true });
	for (const dir of [crashing, missing]) {
		const ls = await runHook(guardHook, bash("ls -la"), { dir });
		assertContract(ls);
		assert.equal(decisionOf(ls), "none");
		assert.match(ls.json.systemMessage, /the guard failed .* was not checked/);
		const check = await runHook(checkHook, {}, { dir });
		assert.match(check.json.systemMessage, /guards are broken: .*(?:boom|Cannot find module)/);
	}
	// every command the table flags is still asked about, so MENTIONS cannot fall behind the rules
	await overCases(async (c) => {
		if (c.expect === "none" || c.command.includes("\\")) return;
		const r = await runHook(guardHook, bash(c.command, c.cwd), { dir: crashing });
		assertContract(r);
		assert.equal(decisionOf(r), "ask", c.command);
	});
});

test("broken: no node, or a node that cannot load TypeScript, is reported at session start and then steps aside", async () => {
	const bin = join(box, "bin-without-node");
	mkdirSync(bin);
	symlinkSync("/bin/sh", join(bin, "sh"));
	for (const env of [{ PATH: bin }, { NODE_OPTIONS: "--no-experimental-strip-types" }]) {
		const start = await runHook(checkHook, {}, { env });
		assert.equal(start.code, 0);
		assert.match(start.json.systemMessage, /guards are OFF.*node/s);
		assert.match(start.json.systemMessage, /22\.18/);
		assert.equal(start.json.hookSpecificOutput.hookEventName, "SessionStart");
		assert.match(start.json.hookSpecificOutput.additionalContext, /not working/);
		const r = await runHook(guardHook, bash("rm -rf build"), { env });
		assert.equal(r.code, 0);
		assert.equal(r.stdout, "");
	}
});

test("broken: rules that load but give wrong answers fail the self-test", async () => {
	const dir = install("wrong");
	writeFileSync(join(dir, "lib", "shell-command.ts"), `
export const detectRiskyOp = () => null; export const detectKill = () => null; export const detectForcePush = () => null;
export const scratchDeleteAllowed = () => false; export const commitScans = () => [];
`);
	const { json } = await runHook(checkHook, {}, { dir });
	assert.match(json.systemMessage, /guards are broken: the self-test gave a wrong answer/);
});

test("a working install says nothing at session start", async () => {
	const r = await runHook(checkHook, {});
	assert.equal(r.code, 0);
	assert.equal(r.stdout, "");
});

test("broken: a git that hangs becomes a prompt before Claude Code's timeout", async () => {
	const bin = join(box, "bin-slow-git");
	mkdirSync(bin);
	writeFileSync(join(bin, "git"), "#!/bin/sh\nexec sleep 30\n");
	chmodSync(join(bin, "git"), 0o755);
	const started = Date.now();
	const r = await runHook(guardHook, bash("git commit -m x"), { env: { PATH: `${bin}:${process.env.PATH}` } });
	assertContract(r);
	assert.equal(decisionOf(r), "ask");
	assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /could not scan this commit \(git took too long\)/);
	assert.ok(Date.now() - started < guardHook.timeout * 1000 - 1000, "answers with a second to spare");
});

test("hook settings: a failure never blocks, and the time limit is short", () => {
	assert.equal(guardHook.onFailure, "continue");
	assert.ok(guardHook.timeout <= 10);
});
