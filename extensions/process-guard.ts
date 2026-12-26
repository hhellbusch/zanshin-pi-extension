/**
 * process-guard.ts
 *
 * Intercepts bash tool calls that terminate processes and requires explicit
 * user confirmation before proceeding. Exists because a broad `pkill` once
 * killed live sessions.
 *
 * Covered: pkill, killall, fuser -k, and kill with any signal (plain
 * `kill PID`, -9, -15, -TERM, -s KILL, ...), including kills fed by
 * `xargs` or nested in `bash -c` / $(...).
 *
 * Allowed without asking: `kill $!` and job specs (`kill %1`), which can only
 * name processes the agent's own shell started; `kill -0` (liveness probe);
 * `kill -l`. Matching is on parsed commands, so a commit message or grep
 * pattern that mentions pkill does not trigger the guard.
 *
 * Own PIDs, also allowed (owner decision, 2026-12-25): a line that is one
 * plain `kill [signal] [--] PID...` where every PID is a strict descendant of
 * this pi process (ownPidKillAllowed in lib/shell-command.ts). Like the
 * risky-ops scratch allow, this reads the raw line, not the parser: the whole
 * trimmed line must be `kill`, an optional signal (-9, -KILL, -s TERM, -n 9),
 * an optional `--`, and positive decimal PIDs. Ownership is proved by walking
 * each PID's parent chain in /proc/<pid>/stat up to process.pid, at the moment
 * of the tool call. A one-line notice shows each such allow. Still asked:
 * pkill, killall, fuser -k; process groups (0, -1, -PGID); pi itself; PIDs
 * that are gone or not descendants, including background jobs reparented to
 * init or a subreaper after their shell exited (pi runs each bash call in a
 * fresh shell, so `cmd &` from an earlier call is usually one of these); a
 * list with any such PID; `kill $(pgrep ...)`, `xargs kill`, `$PID`, quotes,
 * wrappers (sudo, /bin/kill) and any line with a second command. Not Linux
 * (no /proc): always asked.
 *
 * PID reuse: a PID that died and was handed to another process before the call
 * is judged as that new process, so it asks unless the new one is also ours.
 * Within the walk, each parent must have started no later than its child, so a
 * recycled parent PID cannot splice a foreign process into the chain. What is
 * left is the gap between this check and the kill. The kill is the only
 * command in the shell pi starts next, so the gap is milliseconds, unless a
 * later extension's tool_call handler holds the call open. Linux hands out
 * PIDs in order and wraps only at pid_max (4194304 by default on 64-bit), so
 * for a foreign process to take a target's PID in that gap the counter would
 * have to go all the way around.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { askGuard, blockReason, notice } from "../lib/guard-ui.js";
import { detectKill, ownPidKillAllowed } from "../lib/shell-command.js";

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", async (event, ctx) => {
		if (!isToolCallEventType("bash", event)) return;

		const command = event.input.command ?? "";
		const match = detectKill(command);
		if (!match) return;

		const preview =
			command.length > 120 ? `${command.slice(0, 120)}...` : command;

		// Every PID descends from this pi process, checked now.
		if (ownPidKillAllowed(command)) {
			notice(ctx, `process-guard: allowed ${match}: every PID is a descendant of this pi process`);
			return;
		}

		const result = await askGuard(pi, ctx, {
			title: `process-guard: ${match}`,
			body: `This command will terminate processes:\n\n  ${preview}`,
		});

		if (!result.proceed) {
			return {
				block: true,
				reason: blockReason("process-guard", `user declined (${match})`, result.feedback),
			};
		}
	});
}
