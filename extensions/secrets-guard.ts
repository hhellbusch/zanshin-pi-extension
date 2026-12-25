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
 *
 * Known limitation: tool_call fires before the command runs, so in
 * `git add -A && git commit` the files staged by that same command are not
 * in the index yet and are not scanned. Fixing that needs a different design
 * (e.g. a git pre-commit hook), not a better regex here.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { gitCommitDirs } from "../lib/shell-command.js";

// -- Secrets detection ---------------------------------------------------------

interface SecretsPattern {
	pattern: RegExp;
	label: string;
}

/**
 * Patterns that indicate credential material in staged content.
 * Tuned to minimize false positives in infrastructure and config files.
 * All patterns require a non-trivial value (not placeholder strings like
 * "your-password-here" or empty quotes).
 */
const SECRETS_PATTERNS: SecretsPattern[] = [
	{
		// password: "realvalue" or password=realvalue (8+ chars, not a placeholder)
		pattern: /\bpassword\s*[:=]\s*["']?(?!your[-_]|changeme|placeholder|example)[^\s"'\n]{8,}/i,
		label: "password",
	},
	{
		pattern: /\bapi[_-]?key\s*[:=]\s*["']?(?!your[-_]|changeme|placeholder)[^\s"'\n]{10,}/i,
		label: "API key",
	},
	{
		pattern: /\bsecret[_-]?(?:key|access)\s*[:=]\s*["']?(?!your[-_]|changeme|placeholder)[^\s"'\n]{10,}/i,
		label: "secret key",
	},
	{
		pattern: /\baccess[_-]?token\s*[:=]\s*["']?(?!your[-_]|changeme|placeholder)[^\s"'\n]{10,}/i,
		label: "access token",
	},
	// PEM private keys
	{
		pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
		label: "private key (PEM block)",
	},
	// GitHub PAT format: ghp_ followed by 36 alphanumeric chars
	{
		pattern: /ghp_[a-zA-Z0-9]{36}/,
		label: "GitHub personal access token (ghp_...)",
	},
	// sk- keys: OpenAI (sk-..., sk-proj-..., sk-svcacct-...), Anthropic
	// (sk-ant-api03-...), and LiteLLM virtual keys (sk- plus 22 url-safe chars).
	// The lookahead wants a digit or capital so kebab-case words like
	// sk-some-long-identifier-name don't match.
	{
		pattern: /\bsk-(?=[A-Za-z0-9_-]*[0-9A-Z])[A-Za-z0-9_-]{20,}/,
		label: "API key (sk-...)",
	},
	// Slack bot token
	{
		pattern: /xoxb-[0-9]+-[0-9]+-[a-zA-Z0-9]+/,
		label: "Slack bot token (xoxb-...)",
	},
	// AWS access key IDs are 20 uppercase alphanumeric chars starting with AKIA
	{
		pattern: /AKIA[0-9A-Z]{16}/,
		label: "AWS access key ID (AKIA...)",
	},
];

interface SecretsHit {
	label: string;
	line: string;
}

function scanForSecrets(diff: string): SecretsHit[] {
	const hits: SecretsHit[] = [];

	for (const line of diff.split("\n")) {
		if (!line.startsWith("+") || line.startsWith("+++")) continue;

		for (const { pattern, label } of SECRETS_PATTERNS) {
			if (pattern.test(line)) {
				const preview = line.length > 60 ? `${line.slice(0, 60)}...` : line;
				hits.push({ label, line: preview });
				break;
			}
		}
	}

	return hits;
}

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
