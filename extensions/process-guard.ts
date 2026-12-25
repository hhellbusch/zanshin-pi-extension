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
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { askGuard, blockReason } from "../lib/guard-ui.js";
import { detectKill } from "../lib/shell-command.js";

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", async (event, ctx) => {
		if (!isToolCallEventType("bash", event)) return;

		const command = event.input.command ?? "";
		const match = detectKill(command);
		if (!match) return;

		const preview =
			command.length > 120 ? `${command.slice(0, 120)}...` : command;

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
