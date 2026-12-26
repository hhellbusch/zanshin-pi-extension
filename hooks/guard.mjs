/**
 * guard.mjs -- the zanshin guards for Claude Code, as a PreToolUse hook.
 *
 * The rules are not here. They are in lib/shell-command.ts and
 * lib/secrets-scan.ts, which the pi extensions use too; this file only turns
 * their answers into Claude Code's hook JSON. scripts/guard-cases.mjs runs the
 * same commands through both, so the two cannot drift apart.
 *
 * Contract: https://code.claude.com/docs/en/hooks#pretooluse-decision-control
 * (read 2026-12-25, Claude Code 2.1.358). JSON on stdin; exit 0 and one JSON
 * object on stdout. A pi prompt becomes "ask", a pi hard block becomes "deny".
 *
 * Never "allow": that would skip the user's own permission prompt. Silence
 * means "no objection", and Claude Code's normal permission flow decides.
 *
 * When the guard itself breaks, it must neither stop all work nor fail
 * quietly:
 *   - node missing or too old to load TypeScript: reported at session start
 *     (guard.sh, `--check`), then no decision.
 *   - unreadable input: no decision, plus a visible message.
 *   - a crash: "ask" if the command mentions anything a guard covers
 *     (MENTIONS), otherwise no decision plus a visible message.
 *   - too slow: hooks.json gives it 10 s, then Claude Code goes on without it.
 *     The only slow step, git, is capped below that and then asks.
 *
 * Plain JavaScript, not TypeScript, so that an old node can run far enough to
 * say what is wrong.
 */
import { execFileSync } from "node:child_process";

const GIT_BUDGET_MS = 6000;
/** Every command name or git subcommand a guard can flag. Only used when the parser is unavailable. */
const MENTIONS = /\b(?:rm|chmod|shred|dd|mkfs|truncate|pkill|killall|fuser|kill|push|commit)\b/;
const UNATTENDED = "If nobody can approve this, do not look for a way around it: leave it undone and report it.";

const emit = (output) => process.stdout.write(`${JSON.stringify(output)}\n`);
const decide = (permissionDecision, permissionDecisionReason) =>
	emit({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision, permissionDecisionReason } });
const warn = (message) => emit({ systemMessage: `zanshin guards: ${message}` });

const errorText = (err) => String(err?.message ?? err).split("\n")[0].slice(0, 300);
/** This node cannot load .ts files: older than 22.18, or type stripping switched off. */
const cannotLoadTs = (err) => err?.code === "ERR_UNKNOWN_FILE_EXTENSION";

/** WebFetch on YouTube returns no transcript. Off unless ZANSHIN_GUARD_YOUTUBE says what to use instead. */
function youtubeReason(url) {
	const instead = process.env.ZANSHIN_GUARD_YOUTUBE?.trim();
	if (!instead || !URL.canParse(url)) return null;
	const host = new URL(url).hostname.replace(/\.$/, "");
	if (host !== "youtu.be" && host !== "youtube.com" && !host.endsWith(".youtube.com")) return null;
	return `youtube-guard: WebFetch cannot read a YouTube video. Use this instead: ${instead}`;
}

/** secrets-guard: what is staged in each directory the command would commit in. */
async function commitFindings(dirs) {
	const { scanForSecrets } = await import("../lib/secrets-scan.ts");
	const deadline = Date.now() + GIT_BUDGET_MS;
	const hits = [];
	for (const cwd of dirs) {
		let diff;
		try {
			// This runs before the user approved anything, so nothing the repo's config names may run,
			// and color or an external diff must not hide the leading "+".
			diff = execFileSync(
				"git",
				["-c", "core.fsmonitor=false", "diff", "--cached", "--unified=0", "--no-color", "--no-ext-diff", "--no-textconv"],
				{ cwd, encoding: "utf8", maxBuffer: 2 ** 28, stdio: ["ignore", "pipe", "ignore"], timeout: Math.max(1, deadline - Date.now()) },
			);
		} catch (err) {
			// Not a repository, no such directory, no git: the commit fails there too.
			if (typeof err.status === "number" || err.code === "ENOENT") continue;
			return [["ask", `secrets-guard: could not scan the staged changes (${err.code ?? errorText(err)}). Check them for credentials before committing.`]];
		}
		hits.push(...scanForSecrets(diff));
	}
	if (hits.length === 0) return [];
	// File and kind only: the line itself would copy the credential into the transcript.
	const list = [...new Set(hits.map((h) => `  - ${h.label} in ${h.file}`))];
	const more = list.length > 20 ? `\n  - and ${list.length - 20} more` : "";
	return [[
		"deny",
		`secrets-guard: potential credentials in staged content:\n${list.slice(0, 20).join("\n")}${more}\n` +
			"Remove them from the staged files, stage again, then commit. For a false positive such as a docs example, " +
			'use a clearly fake value ("your-password-here"); a comment does not clear it.',
	]];
}

/** Every objection to a shell command, as [decision, reason]. */
async function commandFindings(command, cwd) {
	const rules = await import("../lib/shell-command.ts");
	const findings = [];
	const risky = rules.detectRiskyOp(command);
	if (risky && !rules.scratchDeleteAllowed(command)) {
		findings.push(["ask", `risky-ops-guard: ${risky}. This may lose data for good. ` +
			"(A plain `rm -rf /tmp/some/path`, alone on the line, does not ask.)"]);
	}
	const kill = rules.detectKill(command);
	if (kill) {
		findings.push(["ask", `process-guard: ${kill}. This ends processes that may not be yours. ` +
			"(For a background task you started, use the task-stop tool; `kill $!`, `kill %1` and `kill -0 PID` do not ask.)"]);
	}
	const push = rules.detectForcePush(command);
	if (push) findings.push(["ask", `git-force-push-guard: ${push}. Others may have work based on the old history.`]);
	const dirs = rules.gitCommitDirs(command, cwd);
	if (dirs.length > 0) findings.push(...(await commitFindings(dirs)));
	return findings;
}

async function onToolCall(input) {
	if (typeof input?.tool_name !== "string") return warn("the hook input names no tool, so this call was not checked.");
	if (input.tool_name === "WebFetch") {
		const reason = youtubeReason(input.tool_input?.url);
		if (reason) decide("deny", reason);
		return;
	}
	if (input.tool_name !== "Bash") return;
	const command = input.tool_input?.command;
	if (typeof command !== "string") return warn("the hook input has no command, so this call was not checked.");
	let findings;
	try {
		findings = await commandFindings(command, input.cwd ?? process.cwd());
	} catch (err) {
		if (cannotLoadTs(err)) return; // reported at session start
		const broke = `the guard failed (${errorText(err)}), so this command was not checked.`;
		if (MENTIONS.test(command)) decide("ask", `zanshin guards: ${broke} Read it before approving. ${UNATTENDED}`);
		else warn(broke);
		return;
	}
	if (findings.length === 0) return;
	const denied = findings.filter(([decision]) => decision === "deny");
	if (denied.length > 0) decide("deny", denied.map(([, reason]) => reason).join("\n\n"));
	else decide("ask", `${findings.map(([, reason]) => reason).join("\n\n")}\n\n${UNATTENDED}`);
}

/** SessionStart: prove the guards can run here, and tell the user and Claude when they cannot. */
async function check() {
	let problem;
	try {
		await import("../lib/secrets-scan.ts");
		const found = await commandFindings("rm -rf ./build && git push --force", "/");
		if (found.length === 2) return;
		problem = "are broken: the self-test gave a wrong answer. Some commands go unchecked";
	} catch (err) {
		problem = cannotLoadTs(err)
			? `are OFF for this session: node ${process.versions.node} cannot load TypeScript. Install node 22.18 or newer. Until then no zanshin check runs before rm -r, kills, force-pushes or commits`
			: `are broken: ${errorText(err)}. Until this is fixed they ask about every command that mentions a guarded operation, and check nothing else`;
	}
	emit({
		systemMessage: `zanshin guards ${problem}.`,
		hookSpecificOutput: {
			hookEventName: "SessionStart",
			additionalContext:
				"The zanshin command guards are not working in this session. Ask the user before a recursive delete, " +
				"killing processes or a force-push, and check staged files for credentials before committing.",
		},
	});
}

if (process.argv[2] === "--check") await check();
else {
	try {
		let text = "";
		for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk;
		await onToolCall(JSON.parse(text));
	} catch (err) {
		warn(`could not read the hook input (${errorText(err)}), so this call was not checked.`);
	}
}
