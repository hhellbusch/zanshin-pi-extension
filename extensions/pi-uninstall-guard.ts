/**
 * pi-uninstall-guard.ts
 *
 * HARD-BLOCKS `pi remove` and its alias `pi uninstall` (see pi docs/cli.md),
 * wherever they appear in a command line (`cd ~ && pi remove x`, sudo, bash -c).
 * No confirm dialog, no exceptions. `pi mcp remove` is not affected.
 *
 * Uninstalling a Pi extension silently breaks guards, commands, and system
 * prompt content. The agent depends on these extensions to function -- removing
 * one can break the agent's own ability to prevent the break.
 *
 * Why this is a hard block (not confirm):
 * - The agent is the one running the command. Asking it to "confirm" a
 *   destructive action it doesn't fully understand is unreliable.
 * - After uninstall, the extension stops firing immediately. Guards stop
 *   working, commands disappear, system prompt content vanishes.
 * - There is ZERO legitimate reason for the agent to run `pi remove`.
 *   If a guard is broken in the runtime, the fix is always: push to remote,
 *   pull into cache, operator `/reload`.
 *
 * If the operator wants to uninstall, they do it themselves.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { detectPiPackageRemoval } from "../lib/shell-command.js";

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", async (event) => {
		if (!isToolCallEventType("bash", event)) return;
		if (!detectPiPackageRemoval(event.input.command ?? "")) return;

		return {
			block: true,
			reason: "pi remove/uninstall is hard-blocked. The operator must remove packages manually. " +
				"If a guard extension is broken in the runtime, the fix is: " +
				"push to remote -> pull into cache -> operator /reload. " +
				"Do not attempt to fix a stale runtime by uninstalling/reinstalling.",
		};
	});
}
