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
 * Known limitation: tool_call fires before the command runs, so in
 * `git add -A && git commit` the files staged by that same command are not
 * in the index yet and are not scanned. Fixing that needs a different design
 * (e.g. a git pre-commit hook), not a better regex here.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { scanForSecrets, type SecretsHit } from "../lib/secrets-scan.js";
import { gitCommitDirs } from "../lib/shell-command.js";

// -- Main export ---------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	// -- Pre-commit: secrets scan ----------------------------------------------

	pi.on("tool_call", async (event, ctx) => {
		if (!isToolCallEventType("bash", event)) return;

		const dirs = gitCommitDirs(event.input.command ?? "", ctx.cwd);
		const hits: SecretsHit[] = [];
		for (const cwd of dirs) {
			const { stdout: diff } = await pi.exec("git", ["diff", "--cached", "--unified=0"], { cwd });
			hits.push(...scanForSecrets(diff));
		}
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
					`If this is a false positive (e.g. a docs example or placeholder), ` +
					`use a clearly fake value (e.g. "your-password-here"). The scanner does ` +
					`not read comments, so an explanatory comment will not clear the block.`,
			};
		}
	});
}
