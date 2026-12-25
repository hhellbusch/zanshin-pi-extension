/**
 * risky-ops-guard.ts
 *
 * Intercepts bash tool calls that contain destructive file-system operations
 * and requires explicit user confirmation before proceeding.
 *
 * Covered:
 *   - rm -rf / rm -fr / rm -r -f / rm --recursive --force (any target)
 *   - rm -r (recursive without force -- still destructive)
 *   - chmod -R (recursive permission change)
 *   - chmod 777 / chmod 666 (world-writable grants)
 *   - shred (secure file erasure)
 *   - dd writing to a block device (dd of=/dev/...)
 *   - mkfs (filesystem formatting)
 *   - truncate -s 0 (zero out a file)
 *
 * Matching is on parsed commands (see lib/shell-command.ts), so `git rm -r`,
 * `grep "rm -rf"` and heredoc bodies that mention these commands do not
 * trigger it, while `sudo rm -rf`, `find -exec rm -rf` and `bash -c "..."` do.
 *
 * Not covered (intentionally left to the operator):
 *   - Plain `rm <file>` -- single-file removal, low blast radius.
 *   - `> file` shell redirects -- too noisy to intercept at this layer.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { askGuard, blockReason } from "../lib/guard-ui.js";
import { detectRiskyOp } from "../lib/shell-command.js";

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", async (event, ctx) => {
		if (!isToolCallEventType("bash", event)) return;

		const command = event.input.command ?? "";
		const match = detectRiskyOp(command);
		if (!match) return;

		const preview =
			command.length > 120 ? `${command.slice(0, 120)}...` : command;

		const result = await askGuard(pi, ctx, {
			title: `risky-ops-guard: ${match}`,
			body: `This command may cause irreversible data loss:\n\n  ${preview}`,
		});

		if (!result.proceed) {
			return {
				block: true,
				reason: blockReason(
					"risky-ops-guard",
					`user declined (${match})`,
					result.feedback,
				),
			};
		}
	});
}
