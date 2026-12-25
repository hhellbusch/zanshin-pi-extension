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
 * `bash -c "..."`, `eval`, heredocs and here-strings fed to a shell, `xargs`,
 * `find -exec` and wrappers such as sudo/env/timeout are followed. Text piped
 * into a shell (`curl ... | bash`) and commands run on other hosts (ssh) are not.
 *
 * Fail closed: when a wrapper option is not one it knows (`sudo -Eu root`,
 * `env -S "..."`, `xargs --max-args 1`) or `coproc` is used, the detectors
 * also try the guard at every word of that command, quotes ignored, as the
 * old regex guards did.
 *
 * No relative imports here, so tests can load this file with plain
 * `node --experimental-strip-types`.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

/** One simple command: its words with quotes removed. */
export type Argv = string[];

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const KEYWORDS = new Set(["!", "{", "}", "if", "then", "else", "elif", "fi", "do", "done", "while", "until"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Commands that run another command, mapped to their options that take a
 * separate value. Any other option makes the reading unsure (see unwrapped).
 * env -S is left out on purpose: its value is a command line.
 */
const WRAPPERS = new Map<string, string[]>(Object.entries({
	sudo: ["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U", "-T"],
	doas: ["-u", "-C"],
	env: ["-u", "-C"],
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

/** Index of the backtick closing the one at `open`; an escaped \` inside does not close it. */
function closeBacktick(s: string, open: number): number {
	for (let i = open + 1; i < s.length; i++) {
		if (s[i] === "\\") i++;
		else if (s[i] === "`") return i;
	}
	return s.length;
}

/** The script inside backticks, where a backslash quotes only $, ` and \. */
const backtickBody = (s: string, open: number, end: number): string =>
	s.slice(open + 1, end).replace(/\\([$`\\])/g, "$1");

/**
 * Command substitutions inside a double-quoted string still execute. $(( ))
 * is read as commands too: it can hold $(...) or be `$((cmd); cmd)`.
 */
function substitutionsIn(s: string, into: string[]): void {
	for (let i = 0; i < s.length; i++) {
		if (s[i] === "\\") i++;
		else if (s[i] === "$" && s[i + 1] === "(") {
			const end = closeParen(s, i + 1);
			into.push(s.slice(i + 2, end));
			i = end;
		} else if (s[i] === "`") {
			const end = closeBacktick(s, i);
			into.push(backtickBody(s, i, end));
			i = end;
		}
	}
}

interface Heredoc {
	delim: string;
	stripTabs: boolean;
	owner: Argv;
}

/** Heredoc and here-string text is read as a script when any word of its command is a shell. */
const feedsShell = (owner: Argv): boolean => owner.some((w) => SHELLS.has(base(w)));

/**
 * Commands that run in a subshell (parentheses, substitutions, scripts fed to
 * a shell): a `cd` there does not move the commands after it.
 */
const SUBSHELL = new WeakSet<Argv>();

/**
 * Split a command line into simple commands. Nested commands (substitutions,
 * heredoc scripts) follow the command that contains them.
 */
export function splitCommands(line: string): Argv[] {
	const out: Argv[] = [];
	const nested: string[] = [];
	const heredocs: Heredoc[] = [];
	const hereStrings: string[] = [];
	let argv: Argv = [];
	let word = "";
	let inWord = false;
	let depth = 0; // ( ) nesting
	// What the next completed word is: an argument, a redirect target (dropped), a here-string, or a heredoc delimiter.
	let next: "arg" | "redirect" | "herestring" | "heredoc" | "heredoc-strip" = "arg";

	const endWord = () => {
		if (!inWord) return;
		if (next === "arg") argv.push(word);
		else if (next === "herestring") hereStrings.push(word);
		else if (next !== "redirect") {
			heredocs.push({ delim: word, stripTabs: next === "heredoc-strip", owner: argv });
		}
		next = "arg";
		word = "";
		inWord = false;
	};
	const subshell = (body: string) => {
		for (const cmd of splitCommands(body)) {
			SUBSHELL.add(cmd);
			out.push(cmd);
		}
	};
	const endCommand = () => {
		endWord();
		next = "arg";
		if (feedsShell(argv)) nested.push(...hereStrings);
		hereStrings.length = 0;
		if (argv.length > 0) {
			if (depth !== 0) SUBSHELL.add(argv);
			out.push(argv);
		}
		argv = [];
		for (const body of nested.splice(0)) subshell(body);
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
			if (feedsShell(doc.owner)) subshell(body.join("\n"));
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
			const end = closeBacktick(line, i);
			nested.push(backtickBody(line, i, end));
			word += line.slice(i, end + 1);
			inWord = true;
			i = end;
		} else if (after === "(" && (c === "$" || c === "<" || c === ">")) {
			// $(...), <(...), >(...) also mid-word (x=<(cmd)); $(( )) too, see substitutionsIn
			const end = closeParen(line, i + 1);
			nested.push(line.slice(i + 2, end));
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
			if (c === "(") depth++;
			else if (c === ")") depth--;
		} else if (c === ">" || c === "<" || c === "&") {
			// A bare fd number before the operator (2>, 1>&2) is not an argument.
			if (inWord && /^\d+$/.test(word)) {
				word = "";
				inWord = false;
			} else endWord();
			let j = c === "&" ? i + 1 : i;
			if (line.startsWith("<<<", j)) {
				next = "herestring";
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

/**
 * Strip leading assignments, shell keywords and wrapper commands (sudo, env,
 * xargs, ...). `sure` is false when a wrapper option is not a known one (it
 * may take a value, so the command could start later) or `coproc` is used.
 */
function unwrapped(argv: Argv): { cmd: Argv; sure: boolean } {
	let i = 0;
	let sure = true;
	for (;;) {
		while (i < argv.length && (KEYWORDS.has(argv[i]) || argv[i] === "coproc" || ASSIGNMENT.test(argv[i]))) {
			if (argv[i++] === "coproc") sure = false; // `coproc NAME { ...; }`
		}
		const name = base(argv[i] ?? "");
		const valued = WRAPPERS.get(name);
		if (!valued) return { cmd: argv.slice(i), sure };
		if (name === "command" && /^-[vV]$/.test(argv[i + 1] ?? "")) return { cmd: [], sure }; // a lookup, not a run
		i++;
		while (i < argv.length && argv[i].startsWith("-")) {
			const opt = argv[i++];
			if (opt === "--") break;
			if (valued.includes(opt)) i++;
			else sure = false;
		}
		if (name === "timeout") i++; // the duration operand
	}
}

/** Strip leading assignments, shell keywords and wrapper commands (sudo, env, xargs, ...). */
export function unwrap(argv: Argv): Argv {
	return unwrapped(argv).cmd;
}

/** Every word position of `text` as a possible command, quotes ignored: the fallback for unsure segments. */
function looseCommands(text: string): Argv[] {
	const out: Argv[] = [];
	for (const part of text.split(/[;&|()<>`\n]/)) {
		const words = part.split(/[\s'"\\]+/).filter(Boolean);
		words.forEach((_, k) => out.push(words.slice(k)));
	}
	return out;
}

/** One simple command from splitCommands: its unwrapped form to `out`, the fallback reading to `unsure` if needed. */
function addSegment(argv: Argv, out: Argv[], depth: number, unsure?: Argv[], pre?: Argv[]): void {
	pre?.push(argv);
	const { cmd, sure } = unwrapped(argv);
	addCommand(cmd, out, depth, unsure, pre);
	if (!sure) unsure?.push(...looseCommands(argv.join(" ")));
}

function addCommand(cmd: Argv, out: Argv[], depth: number, unsure?: Argv[], pre?: Argv[]): void {
	if (cmd.length === 0) return;
	out.push(cmd);
	if (depth >= 4) return;
	const name = base(cmd[0]);
	if (SHELLS.has(name)) {
		const flag = cmd.findIndex((a, k) => k > 0 && /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
		if (flag < 0) return;
		// The script follows -c; if more options come first (-c -- '...'), read every operand as a script.
		const rest = cmd.slice(flag + 1);
		const option = (a: string) => /^[-+]/.test(a);
		const scripts = option(rest[0] ?? "") ? rest.filter((a) => !option(a)) : rest.slice(0, 1);
		for (const script of scripts) out.push(...commandsIn(script, depth + 1, unsure, pre));
	} else if (name === "eval") {
		const args = cmd.slice(1);
		if (args[0] === "--") args.shift();
		out.push(...commandsIn(args.join(" "), depth + 1, unsure, pre));
	} else if (name === "find") {
		cmd.forEach((a, k) => {
			if (!/^-(?:exec|execdir|ok|okdir)$/.test(a)) return;
			let end = k + 1;
			while (end < cmd.length && cmd[end] !== ";" && cmd[end] !== "+") end++;
			addSegment(cmd.slice(k + 1, end), out, depth + 1, unsure, pre);
		});
	}
}

/**
 * Every simple command `line` would run, wrappers removed, nested scripts
 * included. Commands the parser is unsure of go to `unsure` when given; the
 * words of every segment as split, before wrappers are removed, go to `pre`.
 */
export function commandsIn(line: string, depth = 0, unsure?: Argv[], pre?: Argv[]): Argv[] {
	const out: Argv[] = [];
	for (const argv of splitCommands(line)) addSegment(argv, out, depth, unsure, pre);
	return out;
}

/** commandsIn, then the fallback readings of segments it was unsure of. What detectors check. */
function candidates(line: string): Argv[] {
	const unsure: Argv[] = [];
	return [...commandsIn(line, 0, unsure), ...unsure];
}

function firstLabel(line: string, label: (cmd: Argv) => string | null): string | null {
	for (const cmd of candidates(line)) {
		const hit = label(cmd);
		if (hit) return hit;
	}
	return null;
}

/** True when a short-flag cluster (-rf, -4k) contains `short`, or `long` appears verbatim. */
function hasFlag(args: Argv, short: string, long?: string): boolean {
	return args.some((a) => a === long || (/^-[A-Za-z0-9]+$/.test(a) && a.includes(short)));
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
	const operands = args.filter((a) => !a.startsWith("-"));
	// the first operand is the remote, unless --repo names it
	const refspecs = args.some((a) => a === "--repo" || a.startsWith("--repo=")) ? operands : operands.slice(1);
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
 * `cd <dir>`. `cd -`, and a cd that may not persist (in a subshell, wrapped,
 * or read by the fallback), add a directory instead of replacing the current
 * one. Other ways of changing directory are not tracked.
 */
export function gitCommitDirs(line: string, cwd: string): string[] {
	const dirs = new Set<string>();
	let here = [cwd];
	let prev: string[] | undefined; // OLDPWD, once the line has changed directory
	for (const argv of splitCommands(line)) {
		const lead = argv.find((w) => !KEYWORDS.has(w) && !ASSIGNMENT.test(w));
		const direct = !SUBSHELL.has(argv) && (lead === "cd" || lead === "pushd");
		const unsure: Argv[] = [];
		const cmds: Argv[] = [];
		addSegment(argv, cmds, 0, unsure);
		[...cmds, ...unsure].forEach((cmd, k) => {
			const name = base(cmd[0]);
			if (name === "cd" || name === "pushd") {
				const to = cmd.slice(1).find((a) => a === "-" || !a.startsWith("-"));
				const moved =
					to === "-" ? prev : here.map((h) => (to === undefined ? homedir() : resolve(h, to.replace(/^~(?=\/|$)/, homedir()))));
				if (!moved) return;
				if (direct && k === 0 && to !== "-") [prev, here] = [here, moved];
				else here = [...new Set([...here, ...moved])];
				return;
			}
			const sub = gitSubcommand(cmd);
			if (sub < 0 || cmd[sub] !== "commit") return;
			for (let dir of here) {
				for (let j = 1; j < sub; j++) {
					if (cmd[j] === "-C" && cmd[j + 1] !== undefined) dir = resolve(dir, cmd[++j]);
				}
				dirs.add(dir);
			}
		});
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

/** chmod argument whose "other" (last) octal digit has the write bit: 2, 3, 6, 7. */
const worldWritable = (args: Argv): boolean => args.some((a) => /^[0-7]?[0-7]{2}[2367]$/.test(a));
const ddToDevice = (args: Argv): boolean => args.some((a) => a.startsWith("of=/dev/") && !HARMLESS_DEVICE.test(a));
const truncatesToZero = (args: Argv): boolean =>
	args.some((a, k) => a === "-s0" || a === "--size=0" || ((a === "-s" || a === "--size") && args[k + 1] === "0"));

/** risky-ops-guard: label for a destructive file-system command, or null. */
export function riskyOpLabel(cmd: Argv): string | null {
	const name = base(cmd[0]);
	const args = cmd.slice(1);
	if (name === "rm" && (hasFlag(args, "r", "--recursive") || hasFlag(args, "R"))) {
		return hasFlag(args, "f", "--force") ? "rm -rf (recursive force delete)" : "rm -r (recursive delete)";
	}
	if (name === "chmod") {
		if (hasFlag(args, "R", "--recursive")) return "chmod -R (recursive permission change)";
		if (worldWritable(args)) return "chmod world-writable (other write bit set)";
	}
	if (name === "shred") return "shred (secure erase)";
	if (name === "dd" && ddToDevice(args)) return "dd writing to block device";
	if (name === "mkfs" || name.startsWith("mkfs.")) return "mkfs (filesystem format)";
	if (name === "truncate" && truncatesToZero(args)) return "truncate -s 0 (zero out file)";
	return null;
}

export function detectRiskyOp(line: string): string | null {
	return firstLabel(line, riskyOpLabel);
}

// -- risky-ops-guard tiers -------------------------------------------------------

/**
 * Operations never auto-allowed by any tier or the judge: mkfs, dd to a
 * device, shred, chmod 777/666 (world-writable, also with -R), truncate -s 0.
 */
export function neverAutoOp(cmd: Argv): boolean {
	const name = base(cmd[0]);
	const args = cmd.slice(1);
	return (
		name === "shred" ||
		name === "mkfs" ||
		name.startsWith("mkfs.") ||
		(name === "dd" && ddToDevice(args)) ||
		(name === "chmod" && worldWritable(args)) ||
		(name === "truncate" && truncatesToZero(args))
	);
}

/**
 * Words that put a line outside tiers 0 and 2: privilege escalation, and
 * xargs/parallel (targets arrive on stdin, so the argv is not the whole story).
 * False positives (`su`, `parallel` as ordinary words) fail safe: an extra prompt.
 */
const ESCALATION = /\b(?:sudo|doas|pkexec|su|xargs|parallel)\b/;
const ESCALATION_WORDS = new Set(["sudo", "doas", "pkexec", "su", "xargs", "parallel"]);

/**
 * Does `line` escalate? Decided two ways, because the parser unwraps
 * sudo/doas/xargs after removing quotes and backslashes (`'s'udo`, `s\udo`,
 * `"sudo"`, `x'a'rgs` all run the real command):
 *   1. the parsed words of every segment (`pre`, see commandsIn), before
 *      wrappers are removed, so whatever the parser unwraps is seen here; and
 *   2. the raw text, and a copy of it with quotes, `$'`/`$"` and backslashes removed,
 *      for words the parser does not segment (its looseCommands fallback).
 */
function escalates(line: string, pre: Argv[]): boolean {
	if (pre.some((argv) => argv.some((w) => ESCALATION_WORDS.has(base(w))))) return true;
	return ESCALATION.test(line) || ESCALATION.test(line.replace(/\\\n/g, "").replace(/\$?['"]|\\/g, ""));
}

/** Commands that can re-point a path between the check and the delete (symlink, rename, mount). */
const PATH_MUTATORS = new Set(["ln", "mv", "mount", "bindfs"]);

/** True when the line contains a never-auto operation (read at every position the detectors read). */
export function hasNeverAutoOp(line: string): boolean {
	return candidates(line).some(neverAutoOp);
}

/** True when the line is outside the judge's reach: never-auto operations and privilege escalation. */
export function judgeExcluded(line: string): boolean {
	if (hasNeverAutoOp(line)) return true;
	const pre: Argv[] = [];
	commandsIn(line, 0, undefined, pre);
	return escalates(line, pre);
}

/**
 * Scratch roots for tier 0, the single list. `TMPDIR` is added when set to an
 * absolute path that is not `/`, not the home directory, does not contain it
 * and is not inside it (a `TMPDIR` under $HOME would make project files scratch).
 * `XDG_RUNTIME_DIR` is deliberately not a root: it holds the session's live
 * sockets (D-Bus, Wayland, PipeWire, gpg-agent, podman).
 */
export const SCRATCH_ROOTS = ["/tmp", "/var/tmp"] as const;
export const SCRATCH_ROOT_ENV = ["TMPDIR"] as const;
/** Top-level entries in a scratch root that belong to the desktop or system, not to a task: dot dirs (.X11-unix, .ICE-unix) and per-service private dirs. */
const SYSTEM_SCRATCH_ENTRY = /^(?:\.|systemd-private-|tmux-|ssh-|pulse-|krb5cc)/;

function realpathOrNull(p: string): string | null {
	try {
		return realpathSync(p);
	} catch {
		return null;
	}
}

/** Resolved scratch roots that exist on this machine. */
export function scratchRoots(env: NodeJS.ProcessEnv = process.env): string[] {
	const home = realpathOrNull(homedir()) ?? homedir();
	const roots = new Set<string>();
	for (const raw of [...SCRATCH_ROOTS, ...SCRATCH_ROOT_ENV.map((name) => env[name] ?? "")]) {
		if (!raw.startsWith("/")) continue;
		const real = realpathOrNull(raw);
		if (!real || real === "/" || real === home || home.startsWith(real + sep) || real.startsWith(home + sep)) continue;
		roots.add(real);
	}
	return [...roots];
}

/** Absolute path with symlinks resolved; for a path that does not exist yet, its nearest existing parent resolved plus the rest. */
function realish(abs: string): string | null {
	const rest: string[] = [];
	for (let cur = abs; ; ) {
		const real = realpathOrNull(cur);
		if (real !== null) return join(real, ...rest.reverse());
		const parent = dirname(cur);
		if (parent === cur) return null;
		rest.push(basename(cur));
		cur = parent;
	}
}

/** Characters that make a word more than a literal path once a shell is done with it. */
const NOT_LITERAL = /[$`*?[\]{}~!#(){}<>|&;\n\\]/;
const BENIGN_RM_FLAG = /^-[rRfvd]+$/;
const BENIGN_RM_LONG = new Set(["--recursive", "--force", "--verbose", "--dir", "--one-file-system", "--preserve-root"]);

/** The operands of an `rm` that tier 0 can reason about, or null for options or an `--` it does not know. */
function rmTargets(args: Argv): string[] | null {
	const targets: string[] = [];
	let operands = false;
	for (const a of args) {
		if (operands || !a.startsWith("-")) targets.push(a);
		else if (a === "--") operands = true;
		else if (!BENIGN_RM_FLAG.test(a) && !BENIGN_RM_LONG.has(a)) return null;
	}
	return targets;
}

/** Number of word positions in `pre` at which the detector's label would fire: the surface read without unwrapping. */
function looseHits(pre: Argv[]): number {
	let n = 0;
	for (const argv of pre) for (let k = 0; k < argv.length; k++) if (riskyOpLabel(argv.slice(k)) !== null) n++;
	return n;
}

/**
 * The flagged operations of `line` when every one of them is an `rm -r`/`rm -rf`
 * and the line is simple enough to reason about, else null. Reads the same
 * surface the detector flags (candidates(): commands plus fallback readings),
 * and gives up on
 *   - escalation (sudo/doas/su/xargs/parallel, quotes and backslashes ignored),
 *   - unsure parses, and ln/mv/mount (re-point a path between check and delete),
 *   - a line where the detector's label fires at more word positions than
 *     commands the parser resolved (`some_wrapper -- rm -rf /x`: not a wrapper
 *     it knows, so the rm hides inside an unknown command's arguments).
 */
function plainRmDeletes(line: string): { flagged: Argv[]; cmds: Argv[] } | null {
	const unsure: Argv[] = [];
	const pre: Argv[] = [];
	const cmds = commandsIn(line, 0, unsure, pre);
	if (unsure.length > 0 || escalates(line, pre) || cmds.some((c) => PATH_MUTATORS.has(base(c[0])))) return null;
	const flagged = [...cmds, ...unsure].filter((c) => riskyOpLabel(c) !== null);
	if (flagged.length === 0 || flagged.some((c) => base(c[0]) !== "rm") || looseHits(pre) > flagged.length) return null;
	return { flagged, cmds };
}

/**
 * Tier 0 of risky-ops-guard: may this line's recursive deletes run without a
 * prompt? Yes only when every risky operation in it is `rm -r`/`rm -rf` and
 * every target
 *   - is a literal absolute path (no $VAR, substitution, glob, ~, brace, `..`),
 *   - after realpath (a missing target is judged by its nearest existing
 *     parent) lies strictly inside a scratch root, never the root itself,
 *     and not in a system entry at its top (.X11-unix, systemd-private-*,
 *     tmux-*, ssh-*).
 * Not for lines with sudo/doas/su/xargs/parallel, with ln/mv/mount, or that
 * the parser was unsure about (see plainRmDeletes). Nothing else is touched:
 * every other risky operation, including never-auto ones, keeps prompting.
 */
export function scratchDeleteAllowed(line: string, env: NodeJS.ProcessEnv = process.env): boolean {
	const plain = plainRmDeletes(line);
	if (!plain) return false;
	const roots = scratchRoots(env);
	if (roots.length === 0) return false;
	return plain.flagged.every((c) => {
		const targets = rmTargets(c.slice(1));
		if (!targets || targets.length === 0) return false;
		return targets.every((t) => {
			if (!t.startsWith("/") || NOT_LITERAL.test(t) || t.split("/").includes("..")) return false;
			const real = realish(t);
			return (
				real !== null &&
				roots.some((root) => real.startsWith(root + sep) && !SYSTEM_SCRATCH_ENTRY.test(real.slice(root.length + 1)))
			);
		});
	});
}

/**
 * Deterministic backstop under a judge "allow" (and the gate before asking
 * it): true only when every flagged operation is an `rm -r`/`rm -rf` whose
 * targets are literal paths (no $VAR, substitution, glob, ~, brace, `..`)
 * that, after realpath, lie strictly inside `cwd`, never `cwd` itself and
 * never `.git` or anything under a `.git`. Refused outright: a `cwd` of `/`,
 * the home directory or an ancestor of it (a project root is not there), a
 * line that changes directory (the targets would be read against the wrong
 * place), and everything plainRmDeletes refuses. Other risky operations
 * (chmod -R and the rest) never pass: the judge may only wave through `rm`.
 */
export function judgeAllowBackstop(line: string, cwd: string): boolean {
	const plain = plainRmDeletes(line);
	if (!plain || plain.cmds.some((c) => ["cd", "pushd", "popd"].includes(base(c[0])))) return false;
	if (!cwd.startsWith("/")) return false;
	const home = realpathOrNull(homedir()) ?? homedir();
	const here = realish(cwd);
	if (here === null || here === "/" || here === home || home.startsWith(here + sep)) return false;
	return plain.flagged.every((c) => {
		const targets = rmTargets(c.slice(1));
		if (!targets || targets.length === 0) return false;
		return targets.every((t) => {
			if (NOT_LITERAL.test(t) || t.split("/").includes("..")) return false;
			const real = realish(resolve(here, t));
			if (real === null || !real.startsWith(here + sep)) return false;
			return !real.slice(here.length + 1).split(sep).includes(".git");
		});
	});
}

// -- pi-uninstall-guard --------------------------------------------------------

/** pi-uninstall-guard: `pi remove` / `pi uninstall` (alias) removes a package. `pi mcp remove` does not. */
export function isPiPackageRemoval(cmd: Argv): boolean {
	if (base(cmd[0]) !== "pi") return false;
	const sub = cmd.slice(1).find((a) => !a.startsWith("-"));
	return sub === "remove" || sub === "uninstall";
}

export function detectPiPackageRemoval(line: string): boolean {
	return candidates(line).some(isPiPackageRemoval);
}
