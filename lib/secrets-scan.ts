/**
 * secrets-scan.ts
 *
 * Credential patterns and the diff scan behind secrets-guard. One copy for
 * both harnesses: extensions/secrets-guard.ts (pi) and hooks/guard.mjs
 * (Claude Code).
 *
 * No relative imports here, so node can load this file with type stripping.
 */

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

export interface SecretsHit {
	label: string;
	/** The added line, cut to 60 characters. It holds the credential: show it only where the pi guard always has. */
	line: string;
	/** Path of the staged file, as the diff header gives it. */
	file: string;
}

/** Credential-looking added lines in a unified diff, at most one hit per line. */
export function scanForSecrets(diff: string): SecretsHit[] {
	const hits: SecretsHit[] = [];
	let file = "";

	for (const line of diff.split("\n")) {
		if (line.startsWith("+++ ")) file = line.slice(4).replace(/^b\//, "").trimEnd();
		if (!line.startsWith("+") || line.startsWith("+++")) continue;

		for (const { pattern, label } of SECRETS_PATTERNS) {
			if (pattern.test(line)) {
				const preview = line.length > 60 ? `${line.slice(0, 60)}...` : line;
				hits.push({ label, line: preview, file });
				break;
			}
		}
	}

	return hits;
}
