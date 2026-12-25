/**
 * shell-command.ts
 *
 * Best-effort reading of a bash tool command as the simple commands it would
 * run, plus the per-guard decisions built on it. Guards match on argv
 * (command name and flags) rather than raw text, so a commit message, grep
 * pattern or heredoc body that merely mentions `pkill` or `rm -rf` does not
 * trigger them.
 *
 * This is not a shell. There is no globbing, expansion or alias handling.
 * It errs toward finding commands: $(...), backticks, process substitution,
 * `bash -c "..."`, `eval`, heredocs fed to a shell, `xargs`, `find -exec` and
 * wrappers such as sudo/env/timeout are followed. Text piped into a shell
 * (`curl ... | bash`) and commands run on other hosts (ssh) are not.
 *
 * No relative imports here, so tests can load this file with plain
 * `node --experimental-strip-types`.
 */
import { homedir } from "node:os";
import { resolve } from "node:path";

/** One simple command: its words with quotes removed. */
export type Argv = string[];

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const KEYWORDS = new Set(["!", "{", "}", "if", "then", "else", "elif", "fi", "do", "done", "while", "until"]);

/** Commands that run another command, mapped to their options that take a separate value. */
const WRAPPERS = new Map<string, string[]>(Object.entries({
	sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U", "-T"],
	doas: ["-u", "-C"],
	env: ["-u", "-C", "-S"],
	nice: ["-n"],
	ionice: ["-c", "-n", "-p"],
	nohup: [],
	setsid: [],
	command: [],
	builtin: [],
	exec: ["-a"],
	time: ["-f", "-o"],
	stdbuf: ["-i", "-o", "-e"],
	timeout: ["-s", "-k", "--signal", "--kill-after"],
	xargs: ["-a", "-d", "-E", "-I", "-L", "-n", "-P", "-s"],
}));

const base = (word: string): string => word.slice(word.lastIndexOf("/") + 1);

// -- Tokenizer -----------------------------------------------------------------

/** Index of the `)` matching the `(` at `open`, skipping quoted text. */
function closeParen(s: string, open: number): number {
	let depth = 0;
	for (let i = open; i < s.length; i++) {
		const c = s[i];
		if (c === "\\") i++;
		else if (c === "'") {
			const end = s.indexOf("'", i + 1);
			i = end < 0 ? s.length : end;
		} else if (c === '"') i = closeQuote(s, i);
		else if (c === "(") depth++;
		else if (c === ")" && --depth === 0) return i;
	}
	return s.length;
}

/** Index of the `"` closing the double quote at `open`. */
function closeQuote(s: string, open: number): number {
	for (let i = open + 1; i < s.length; i++) {
		if (s[i] === "\\") i++;
		else if (s[i] === '"') return i;
		else if (s[i] === "$" && s[i + 1] === "(") i = closeParen(s, i + 1);
	}
	return s.length;
}

/** Command substitutions inside a double-quoted string still execute. */
function substitutionsIn(s: string, into: string[]): void {
	for (let i = 0; i < s.length; i++) {
		if (s[i] === "\\") i++;
		else if (s[i] === "$" && s[i + 1] === "(") {
			const end = closeParen(s, i + 1);
			if (s[i + 2] !== "(") into.push(s.slice(i + 2, end));
			i = end;
		} else if (s[i] === "`") {
			const end = s.indexOf("`", i + 1);
			into.push(s.slice(i + 1, end < 0 ? s.length : end));
			i = end < 0 ? s.length : end;
		}
	}
}

interface Heredoc {
	delim: string;
	stripTabs: boolean;
	owner: Argv;
}

/** A heredoc is a script when it feeds a shell that has no script or -c operand. */
function feedsShell(owner: Argv): boolean {
	const cmd = unwrap(owner);
	return SHELLS.has(base(cmd[0] ?? "")) && cmd.slice(1).every((a) => a.startsWith("-"));
}

/**
 * Split a command line into simple commands. Nested commands (substitutions,
 * heredoc scripts) follow the command that contains them.
 */
export function splitCommands(line: string): Argv[] {
	const out: Argv[] = [];
	const nested: string[] = [];
	const heredocs: Heredoc[] = [];
	let argv: Argv = [];
	let word = "";
	let inWord = false;
	// What the next completed word is: an argument, a redirect target (dropped), or a heredoc delimiter.
	let next: "arg" | "redirect" | "heredoc" | "heredoc-strip" = "arg";

	const endWord = () => {
		if (!inWord) return;
		if (next === "arg") argv.push(word);
		else if (next !== "redirect") {
			heredocs.push({ delim: word, stripTabs: next === "heredoc-strip", owner: argv });
		}
		next = "arg";
		word = "";
		inWord = false;
	};
	const endCommand = () => {
		endWord();
		if (argv.length > 0) out.push(argv);
		argv = [];
		for (const body of nested.splice(0)) out.push(...splitCommands(body));
	};
	// Consume heredoc bodies after the newline at `nl`; returns the last consumed index.
	const readHeredocs = (nl: number): number => {
		let pos = nl + 1;
		for (const doc of heredocs.splice(0)) {
			const body: string[] = [];
			while (pos < line.length) {
				const eol = line.indexOf("\n", pos);
				const end = eol < 0 ? line.length : eol;
				const text = line.slice(pos, end);
				pos = end + 1;
				if ((doc.stripTabs ? text.replace(/^\t+/, "") : text) === doc.delim) break;
				body.push(text);
			}
			if (feedsShell(doc.owner)) out.push(...splitCommands(body.join("\n")));
		}
		return pos - 1;
	};

	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		const after = line[i + 1];
		if (c === "\\") {
			if (after !== "\n" && after !== undefined) {
				word += after;
				inWord = true;
			}
			i++;
		} else if (c === "'" || (c === "$" && after === "'")) {
			const open = c === "'" ? i : i + 1;
			let end = line.indexOf("'", open + 1);
			// $'...' allows \' inside
			while (c === "$" && end > 0 && line[end - 1] === "\\") end = line.indexOf("'", end + 1);
			if (end < 0) end = line.length;
			word += line.slice(open + 1, end);
			inWord = true;
			i = end;
		} else if (c === '"') {
			const end = closeQuote(line, i);
			const body = line.slice(i + 1, end);
			word += body.replace(/\\(["\\$`])/g, "$1");
			substitutionsIn(body, nested);
			inWord = true;
			i = end;
		} else if (c === "`") {
			let end = line.indexOf("`", i + 1);
			if (end < 0) end = line.length;
			nested.push(line.slice(i + 1, end));
			word += line.slice(i, end + 1);
			inWord = true;
			i = end;
		} else if (after === "(" && (c === "$" || ((c === "<" || c === ">") && !inWord))) {
			const end = closeParen(line, i + 1);
			if (line[i + 2] !== "(") nested.push(line.slice(i + 2, end)); // $(( )) is arithmetic
			word += line.slice(i, end + 1);
			inWord = true;
			i = end;
		} else if (c === "#" && !inWord) {
			const eol = line.indexOf("\n", i);
			i = (eol < 0 ? line.length : eol) - 1;
		} else if (c === " " || c === "\t") {
			endWord();
		} else if (c === "\n") {
			endCommand();
			i = readHeredocs(i);
		} else if (c === ";" || c === "|" || c === "(" || c === ")" || (c === "&" && after !== ">")) {
			endCommand();
		} else if (c === ">" || c === "<" || c === "&") {
			// A bare fd number before the operator (2>, 1>&2) is not an argument.
			if (inWord && /^\d+$/.test(word)) {
				word = "";
				inWord = false;
			} else endWord();
			let j = c === "&" ? i + 1 : i;
			if (line.startsWith("<<<", j)) {
				next = "redirect";
				i = j + 2;
			} else if (line.startsWith("<<", j)) {
				j += 2;
				const strip = line[j] === "-";
				next = strip ? "heredoc-strip" : "heredoc";
				i = strip ? j : j - 1;
			} else {
				while (line[j + 1] === ">" || line[j + 1] === "|") j++;
				if (line[j + 1] === "&") {
					// fd duplication (>&2, <&-) has no file target
					j++;
					while (/[\d-]/.test(line[j + 1] ?? "")) j++;
				} else next = "redirect";
				i = j;
			}
		} else {
			word += c;
			inWord = true;
		}
	}
	endCommand();
	return out;
}

/** Strip leading assignments, shell keywords and wrapper commands (sudo, env, xargs, ...). */
export function unwrap(argv: Argv): Argv {
	let i = 0;
	for (;;) {
		while (i < argv.length && (KEYWORDS.has(argv[i]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i]))) i++;
		const name = base(argv[i] ?? "");
		const valued = WRAPPERS.get(name);
		if (!valued) return argv.slice(i);
		if (name === "command" && /^-[vV]$/.test(argv[i + 1] ?? "")) return []; // a lookup, not a run
		i++;
		while (i < argv.length && argv[i].startsWith("-") && argv[i] !== "-") {
			const opt = argv[i++];
			if (opt === "--") break;
			if (valued.includes(opt)) i++;
		}
		if (name === "timeout") i++; // the duration operand
	}
}

function addCommand(cmd: Argv, out: Argv[], depth: number): void {
	if (cmd.length === 0) return;
	out.push(cmd);
	if (depth >= 4) return;
	const name = base(cmd[0]);
	if (SHELLS.has(name)) {
		const flag = cmd.findIndex((a, k) => k > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
		if (flag > 0 && cmd[flag + 1] !== undefined) out.push(...commandsIn(cmd[flag + 1], depth + 1));
	} else if (name === "eval") {
		out.push(...commandsIn(cmd.slice(1).join(" "), depth + 1));
	} else if (name === "find") {
		cmd.forEach((a, k) => {
			if (!/^-(?:exec|execdir|ok|okdir)$/.test(a)) return;
			let end = k + 1;
			while (end < cmd.length && cmd[end] !== ";" && cmd[end] !== "+") end++;
			addCommand(unwrap(cmd.slice(k + 1, end)), out, depth + 1);
		});
	}
}

/** Every simple command `line` would run, wrappers removed, nested scripts included. */
export function commandsIn(line: string, depth = 0): Argv[] {
	const out: Argv[] = [];
	for (const argv of splitCommands(line)) addCommand(unwrap(argv), out, depth);
	return out;
}

function firstLabel(line: string, label: (cmd: Argv) => string | null): string | null {
	for (const cmd of commandsIn(line)) {
		const hit = label(cmd);
		if (hit) return hit;
	}
	return null;
}

/** True when a short-flag cluster (-rf) contains `short`, or `long` appears verbatim. */
function hasFlag(args: Argv, short: string, long?: string): boolean {
	return args.some((a) => a === long || (/^-[A-Za-z]+$/.test(a) && a.includes(short)));
}

// -- git -----------------------------------------------------------------------

/** git global options that take a separate value. */
const GIT_VALUED = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);

/** Index of the git subcommand (after global options), or -1 if `cmd` is not git. */
function gitSubcommand(cmd: Argv): number {
	if (base(cmd[0]) !== "git") return -1;
	for (let k = 1; k < cmd.length; k++) {
		if (GIT_VALUED.has(cmd[k])) k++;
		else if (!cmd[k].startsWith("-")) return k;
	}
	return -1;
}

const PROTECTED_BRANCH = /^(?:main|master|develop|release(?:[/-].*)?)$/;

/** git-force-push-guard: label for a force push, or null. */
export function forcePushLabel(cmd: Argv): string | null {
	const sub = gitSubcommand(cmd);
	if (sub < 0 || cmd[sub] !== "push") return null;
	const args = cmd.slice(sub + 1);
	const refspecs = args.filter((a) => !a.startsWith("-")).slice(1); // first operand is the remote
	const force =
		args.some((a) => a === "--force" || a.startsWith("--force-with-lease") || /^-[A-Za-z]*f[A-Za-z]*$/.test(a)) ||
		refspecs.some((r) => r.startsWith("+"));
	if (!force) return null;
	const toProtected = refspecs.some((r) => {
		const dst = r.replace(/^\+/, "").split(":").pop() ?? "";
		return PROTECTED_BRANCH.test(dst.replace(/^refs\/heads\//, ""));
	});
	return toProtected
		? "force-push to protected branch (main/master/develop/release)"
		: "force-push (may rewrite shared history)";
}

export function detectForcePush(line: string): string | null {
	return firstLabel(line, forcePushLabel);
}

/**
 * secrets/url/relative-link guards: directories where `line` runs
 * `git commit`, resolved from `cwd`. Follows `git -C <dir>` and an earlier
 * `cd <dir>`; other ways of changing directory are not tracked.
 */
export function gitCommitDirs(line: string, cwd: string): string[] {
	const dirs = new Set<string>();
	let here = cwd;
	for (const cmd of commandsIn(line)) {
		const name = base(cmd[0]);
		if (name === "cd" || name === "pushd") {
			const to = cmd.slice(1).find((a) => a === "-" || !a.startsWith("-"));
			if (to === undefined) here = homedir();
			else if (to !== "-") here = resolve(here, to.replace(/^~(?=\/|$)/, homedir()));
			continue;
		}
		const sub = gitSubcommand(cmd);
		if (sub < 0 || cmd[sub] !== "commit") continue;
		let dir = here;
		for (let k = 1; k < sub; k++) {
			if (cmd[k] === "-C" && cmd[k + 1] !== undefined) dir = resolve(dir, cmd[++k]);
		}
		dirs.add(dir);
	}
	return [...dirs];
}

// -- process-guard ---------------------------------------------------------------

/** process-guard: label for a command that terminates processes, or null. */
export function killLabel(cmd: Argv): string | null {
	const name = base(cmd[0]);
	if (name === "pkill") return "pkill (kills every process matching a pattern)";
	if (name === "killall") return "killall (kills every process with a name)";
	if (name === "fuser") return hasFlag(cmd.slice(1), "k", "--kill") ? "fuser -k (kills processes using a file or port)" : null;
	if (name !== "kill") return null;

	let signal = "TERM";
	const targets: string[] = [];
	for (let k = 1; k < cmd.length; k++) {
		const a = cmd[k];
		if (a === "--") {
			targets.push(...cmd.slice(k + 1));
			break;
		}
		if (a === "-l" || a === "-L" || a === "--list" || a === "--table") return null; // lists signal names
		if (a === "-s" || a === "-n" || a === "--signal") signal = cmd[++k] ?? signal;
		else if (a.startsWith("--signal=")) signal = a.slice("--signal=".length);
		else if (a.startsWith("-")) signal = a.slice(1); // -9, -KILL, -SIGTERM
		else targets.push(a);
	}
	signal = signal.toUpperCase().replace(/^SIG/, "");
	if (signal === "0") return null; // liveness probe; delivers nothing
	// $! and job specs (%1) name processes this shell started -- the agent's own.
	if (targets.length > 0 && targets.every((t) => t === "$!" || /^%(?:\d+|%|\+|-)?$/.test(t))) return null;
	return `kill -${signal} ${targets.join(" ") || "(PIDs from stdin)"}`;
}

export function detectKill(line: string): string | null {
	return firstLabel(line, killLabel);
}

// -- risky-ops-guard -----------------------------------------------------------

/** Device paths that are safe dd targets. */
const HARMLESS_DEVICE = /^of=\/dev\/(?:null|stdout|stderr|fd\/\d+)$/;

/** risky-ops-guard: label for a destructive file-system command, or null. */
export function riskyOpLabel(cmd: Argv): string | null {
	const name = base(cmd[0]);
	const args = cmd.slice(1);
	if (name === "rm" && (hasFlag(args, "r", "--recursive") || hasFlag(args, "R"))) {
		return hasFlag(args, "f", "--force") ? "rm -rf (recursive force delete)" : "rm -r (recursive delete)";
	}
	if (name === "chmod") {
		if (hasFlag(args, "R", "--recursive")) return "chmod -R (recursive permission change)";
		// "other" (last) octal digit has the write bit: 2, 3, 6, 7
		if (args.some((a) => /^[0-7]?[0-7]{2}[2367]$/.test(a))) return "chmod world-writable (other write bit set)";
	}
	if (name === "shred") return "shred (secure erase)";
	if (name === "dd" && args.some((a) => a.startsWith("of=/dev/") && !HARMLESS_DEVICE.test(a))) {
		return "dd writing to block device";
	}
	if (name === "mkfs" || name.startsWith("mkfs.")) return "mkfs (filesystem format)";
	if (
		name === "truncate" &&
		args.some((a, k) => a === "-s0" || a === "--size=0" || ((a === "-s" || a === "--size") && args[k + 1] === "0"))
	) {
		return "truncate -s 0 (zero out file)";
	}
	return null;
}

export function detectRiskyOp(line: string): string | null {
	return firstLabel(line, riskyOpLabel);
}

// -- pi-uninstall-guard --------------------------------------------------------

/** pi-uninstall-guard: `pi remove` / `pi uninstall` (alias) removes a package. `pi mcp remove` does not. */
export function isPiPackageRemoval(cmd: Argv): boolean {
	if (base(cmd[0]) !== "pi") return false;
	const sub = cmd.slice(1).find((a) => !a.startsWith("-"));
	return sub === "remove" || sub === "uninstall";
}

export function detectPiPackageRemoval(line: string): boolean {
	return commandsIn(line).some(isPiPackageRemoval);
}
