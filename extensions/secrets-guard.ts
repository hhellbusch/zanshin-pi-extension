/**
 * secrets-guard.ts
 *
 * Pre-commit gate: scans staged content for credentials and blocks
 * the commit if any are found.
 *
 * This is the only remaining gate. Compound-command blocking, scope
 * warnings, and the review loop were removed because:
 *
 *   - Compound check defeated by guard's own pre-run `git add -A`
 *   - Scope/convention warnings add noise on every commit
 *   - Review loop impossible to satisfy (diff always empty when checked)
 *
 * The secrets scan has clear, reliable value -- it prevents credential
 * leaks that the L0 prompt's instructions can't catch.
 *
 * Detection: any `git commit` the bash command would run, in the directory
 * it would run in (`git -C`, a preceding `cd`; see lib/shell-command.ts).
 * The patterns are in lib/secrets-scan.ts, shared with the Claude Code hook.
 *
 * tool_call fires before the command runs, so what the command stages itself
 * is looked up in the working tree: `git add X && git commit`, `git commit -a`
 * and `git commit X` (commitScans). A file that does not exist yet, because the
 * same command writes it first, is not seen; a git pre-commit hook would see it.
 *
 * When git cannot show the content (a timeout, a damaged or partial clone),
 * the guard asks instead of letting the commit through unseen.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { askGuard, blockReason } from "../lib/guard-ui.js";
import { scanCommits } from "../lib/secrets-scan.js";
import { commitScans } from "../lib/shell-command.js";

// -- Main export ---------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	// -- Pre-commit: secrets scan ----------------------------------------------

	pi.on("tool_call", async (event, ctx) => {
		if (!isToolCallEventType("bash", event)) return;

		const scans = commitScans(event.input.command ?? "", ctx.cwd);
		if (scans.length === 0) return;
		const { hits, guessed, failed } = await scanCommits(scans);
		if (hits.length > 0) {
			const hitLines = hits
				.map((h) => `  \u274c  [${h.label}]  ${h.line}`)
				.join("\n");

			return {
				block: true,
				reason:
					`secrets-guard: potential credentials detected in staged content.\n\n` +
					`${hitLines}\n\n` +
					`Remove the credential from the staged file before committing. ` +
					`If a listed file is not meant for this commit, name the files to add. ` +
					`Run the fix as its own command, then commit. ` +
					`If this is a false positive (e.g. a docs example or placeholder), ` +
					`use a clearly fake value (e.g. "your-password-here"). The scanner does ` +
					`not read comments, so an explanatory comment will not clear the block.`,
			};
		}
		if (guessed.length > 0) {
			const list = [...new Set(guessed.map((h) => `[${h.label}] in ${h.file}`))].slice(0, 20).join("\n");
			const result = await askGuard(pi, ctx, {
				title: "secrets-guard: potential credentials, which may not be part of this commit",
				body: `The command does not say which files it adds, so all changed files were scanned:\n${list}`,
			});
			if (!result.proceed) {
				return { block: true, reason: blockReason("secrets-guard", `user declined (potential credentials that this commit may add: ${list})`, result.feedback) };
			}
		}
		if (failed) {
			const result = await askGuard(pi, ctx, {
				title: "secrets-guard: could not scan this commit",
				body: `git could not show what would be committed (${failed}). Check it for credentials before committing.`,
			});
			if (!result.proceed) {
				return { block: true, reason: blockReason("secrets-guard", `user declined (scan failed: ${failed})`, result.feedback) };
			}
		}
	});
}
