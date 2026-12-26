/**
 * git-force-push-guard.ts
 *
 * Intercepts git push commands that force-push and requires explicit user
 * confirmation before proceeding. Pushes to main/master/develop/release are
 * labelled as protected.
 *
 * Force-pushes rewrite history that other sessions (and paude harvest cycles)
 * depend on. They break the repo as truth anchor -- a fresh session fetching
 * from origin will silently discard commits it hasn't seen.
 *
 * Covered (parsed as argv, so `git commit -m "--force"` does not match):
 *   - git push --force / -f / short-flag clusters such as -uf
 *   - git push --force-with-lease[=<ref>]
 *   - git push <remote> +<refspec>
 *   - git push --mirror
 *
 * Not intercepted:
 *   - Plain pushes, --dry-run, and pull --rebase
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { askGuard, blockReason } from "../lib/guard-ui.js";
import { detectForcePush } from "../lib/shell-command.js";

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", async (event, ctx) => {
		if (!isToolCallEventType("bash", event)) return;

		const command = event.input.command ?? "";
		const match = detectForcePush(command);
		if (!match) return;

		const preview =
			command.length > 120 ? `${command.slice(0, 120)}...` : command;

		const result = await askGuard(pi, ctx, {
			title: `git-force-push-guard: ${match}`,
			body: `This command rewrites shared history:\n\n  ${preview}\n\nThis can break cross-session state for other users or harvest cycles.`,
		});

		if (!result.proceed) {
			return {
				block: true,
				reason: blockReason(
					"git-force-push-guard",
					"user declined",
					result.feedback,
				),
			};
		}
	});
}
