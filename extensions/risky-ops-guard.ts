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
 *   - find -delete
 *   - chmod 777 / chmod 666 / chmod a+w (world-writable grants)
 *   - shred (secure file erasure)
 *   - dd writing to a block device (dd of=/dev/...)
 *   - mkfs (filesystem formatting)
 *   - truncate -s 0 (zero out a file)
 *
 * Matching is on parsed commands (see lib/shell-command.ts), so `git rm -r`,
 * `grep "rm -rf"` and heredoc bodies that mention these commands do not
 * trigger it, while `sudo rm -rf`, `find -exec rm -rf` and `bash -c "..."` do.
 *
 * Tiers, in order (a flagged command runs the first one that applies).
 * Auto-allow only for a single plain rm of literal paths: both allows below
 * read the raw command line, not the parser, so a quoting or wrapper edge case
 * the parser gets wrong cannot turn a prompt into an allow. The parser still
 * decides whether to ask, never whether to allow.
 *
 *   Tier 0, deterministic allow, no prompt. The whole line, trimmed, is one
 *   `rm` with known flags (-r -R -f -v -d, --recursive, --force, ...), an
 *   optional `--`, and absolute paths made only of [A-Za-z0-9._@+/-] with no
 *   `..` component; one `2>/dev/null` at the end is ignored. Every path must
 *   then lie strictly inside a scratch root after realpath. Scratch roots
 *   (SCRATCH_ROOTS in lib/shell-command.ts): /tmp, /var/tmp, $TMPDIR
 *   ($XDG_RUNTIME_DIR is not one: live sockets; neither is a $TMPDIR inside
 *   the home directory). Still asked: a scratch root itself,
 *   top-level system entries (.X11-unix, systemd-private-*, tmux-*, ssh-*),
 *   symlinks that leave scratch, and every line with anything else in it: more
 *   than one command, `;` `&` `|`, quotes, `$`, backticks, backslashes, globs,
 *   `~`, wrappers (sudo, env, bash -c, xargs, find -exec), relative paths.
 *   Each auto-allow shows a one-line notice (notify, or stderr without a UI).
 *
 *   Never auto-allowed, as a consequence: mkfs, dd of=/dev/*, shred, chmod,
 *   truncate, anything under sudo/doas/su; none of them is a plain rm.
 *
 *   Tier 2, local-model judge, off unless ZANSHIN_GUARD_JUDGE=local (see
 *   lib/guard-judge.ts). Asks the llama-server on 127.0.0.1:8080 to rule on
 *   the command. It can only turn a prompt into an allow; timeout (4 s, plus up
 *   to 1.5 s for the git status it reads first), error or an unparsable reply
 *   keeps the prompt. It is only asked, and its allow only counts, when the
 *   line is the same plain `rm` (paths may also be relative) and every target
 *   resolves strictly inside the cwd, never the cwd itself, with no `.git`
 *   component in the target or the cwd, and the cwd is not /, home or an
 *   ancestor of home (judgeAllowBackstop). `env -C`, `cd`, `sudo`, quotes and
 *   multi-command lines never reach it. Decisions go to
 *   ~/.local/state/zanshin/guard-ledger.jsonl.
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
import { detectRiskyOp, judgeAllowBackstop, scratchDeleteAllowed } from "../lib/shell-command.js";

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

		// Tier 0: a single plain rm of literal paths in scratch space.
		if (scratchDeleteAllowed(command)) {
			notice(ctx, `risky-ops-guard: allowed ${match} inside scratch space: ${preview}`);
			return;
		}

		// Tier 2: local-model judge, opt-in. Can only turn the prompt into an allow,
		// and only for a plain rm the deterministic backstop already accepts: whatever
		// the model says (or was talked into saying), nothing else runs unasked.
		if (judgeEnabled() && judgeAllowBackstop(command, ctx.cwd)) {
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
