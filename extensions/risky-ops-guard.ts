/**
 * risky-ops-guard.ts
 *
 * Intercepts bash tool calls that contain destructive file-system operations
 * and, unless a tier below clears it, requires explicit user confirmation.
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
 * Tiers, in order (a flagged command runs the first one that applies):
 *
 *   Tier 0, deterministic allow, no prompt. `rm -r`/`rm -rf` whose every
 *   target is a literal absolute path strictly inside a scratch root, after
 *   realpath. Scratch roots (SCRATCH_ROOTS in lib/shell-command.ts):
 *   /tmp, /var/tmp, $TMPDIR ($XDG_RUNTIME_DIR is not one: live sockets; neither
 *   is a $TMPDIR inside the home directory).
 *   Not allowed, so still asked: top-level system entries (.X11-unix,
 *   systemd-private-*, tmux-*, ssh-*), a scratch root itself, relative
 *   paths, `..`, $VAR, substitutions, globs,
 *   ~, symlinks that leave scratch, sudo/doas/su, xargs, lines that also run
 *   ln/mv/mount, any other risky operation in the same line, and a line whose
 *   `rm -rf` words outnumber the commands the parser resolved. Sudo and
 *   friends are recognised with quotes and backslashes removed (`'s'udo`). `find
 *   -delete` is not detected by the parser, so it never reaches this guard.
 *   Each auto-allow shows a one-line notice (notify, or stderr without a UI).
 *
 *   Never auto-allowed by any tier, judge included: mkfs, dd of=/dev/*,
 *   shred, chmod 777/666 (world-writable), truncate -s 0; also anything run
 *   through sudo/doas/su.
 *
 *   Tier 2, local-model judge, off unless ZANSHIN_GUARD_JUDGE=local (see
 *   lib/guard-judge.ts). Asks the llama-server on 127.0.0.1:8080 to rule on
 *   the command. It can only turn a prompt into an allow; timeout (4 s, plus up
 *   to 1.5 s for the git status it reads first), error or an unparsable reply
 *   keeps the prompt. It is only asked, and its allow only counts, when every
 *   flagged operation is an `rm -r` on literal paths strictly inside the cwd,
 *   never the cwd itself, `.git` or anything under it (judgeAllowBackstop).
 *   Decisions go to ~/.local/state/zanshin/guard-ledger.jsonl.
 *
 *   Tier 3, the prompt. While it is open the pane is reported to herdr as
 *   blocked (lib/guard-ui.ts), so a stalled session is visible.
 *
 * Not covered (intentionally left to the operator):
 *   - Plain `rm <file>` -- single-file removal, low blast radius.
 *   - `> file` shell redirects -- too noisy to intercept at this layer.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { askGuard, blockReason } from "../lib/guard-ui.js";
import { judgeCommand, judgeEnabled } from "../lib/guard-judge.js";
import { detectRiskyOp, judgeAllowBackstop, judgeExcluded, scratchDeleteAllowed } from "../lib/shell-command.js";

/** One visible line: the UI when there is one (stderr would corrupt the TUI), stderr otherwise. */
function notice(ctx: ExtensionContext, message: string): void {
	if (ctx.hasUI) ctx.ui.notify(message, "info");
	else console.error(message);
}

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", async (event, ctx) => {
		if (!isToolCallEventType("bash", event)) return;

		const command = event.input.command ?? "";
		const match = detectRiskyOp(command);
		if (!match) return;

		const preview =
			command.length > 120 ? `${command.slice(0, 120)}...` : command;

		// Tier 0: recursive deletes confined to scratch space.
		if (scratchDeleteAllowed(command)) {
			notice(ctx, `risky-ops-guard: allowed ${match} inside scratch space: ${preview}`);
			return;
		}

		// Tier 2: local-model judge, opt-in. Can only turn the prompt into an allow,
		// and only for deletes the deterministic backstop already accepts: whatever
		// the model says (or was talked into saying), nothing else runs unasked.
		if (judgeEnabled() && !judgeExcluded(command) && judgeAllowBackstop(command, ctx.cwd)) {
			const judged = await judgeCommand(command, ctx.cwd);
			if (judged.verdict === "allow") {
				notice(ctx, `risky-ops-guard: judge allowed ${match}: ${judged.reason || preview}`);
				return;
			}
		}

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
