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
import { readFileSync, realpathSync } from "node:fs";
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
function addSegment(argv: Argv, out: Argv[], depth: number, unsure?: Argv[]): void {
	const { cmd, sure } = unwrapped(argv);
	addCommand(cmd, out, depth, unsure);
	if (!sure) unsure?.push(...looseCommands(argv.join(" ")));
}

function addCommand(cmd: Argv, out: Argv[], depth: number, unsure?: Argv[]): void {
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
		for (const script of scripts) out.push(...commandsIn(script, depth + 1, unsure));
	} else if (name === "eval") {
		const args = cmd.slice(1);
		if (args[0] === "--") args.shift();
		out.push(...commandsIn(args.join(" "), depth + 1, unsure));
	} else if (name === "find") {
		cmd.forEach((a, k) => {
			if (!/^-(?:exec|execdir|ok|okdir)$/.test(a)) return;
			let end = k + 1;
			while (end < cmd.length && cmd[end] !== ";" && cmd[end] !== "+") end++;
			addSegment(cmd.slice(k + 1, end), out, depth + 1, unsure);
		});
	}
}

/**
 * Every simple command `line` would run, wrappers removed, nested scripts
 * included. Commands the parser is unsure of go to `unsure` when given.
 */
export function commandsIn(line: string, depth = 0, unsure?: Argv[]): Argv[] {
	const out: Argv[] = [];
	for (const argv of splitCommands(line)) addSegment(argv, out, depth, unsure);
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

/**
 * The raw words of `line`, trimmed and split on spaces and tabs only: no
 * quoting, escapes or operators are interpreted. The deterministic allows
 * (plainRmPaths, plainKillPids) read this instead of the parser, so a line
 * with a newline, `;`, `|`, quote, `$` or backtick leaves a word their strict
 * patterns reject, and a parser edge case cannot become an allow.
 */
const rawWords = (line: string): string[] => line.replace(/^[ \t\n]+|[ \t\n]+$/g, "").split(/[ \t]+/);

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

/** A signal as `-s`/`-n` take it or `-<signal>` carries it: a number or a name (9, KILL, SIGTERM). */
const SIGNAL = /^(?:[0-9]+|[A-Za-z][A-Za-z0-9]*)$/;
/** A single process: positive decimal, no leading zero. Rejects 0, -1 and -PGID (process groups). */
const PID = /^[1-9][0-9]*$/;

/**
 * The PIDs of `line` when its raw text (rawWords) is one plain `kill`: an
 * optional signal (`-9`, `-KILL`, `-SIGTERM`, `-s KILL`, `-n 9`), an optional
 * `--`, then only positive decimal PIDs. Else null. Process groups (`0`, `-1`,
 * `-PGID`), `$!`, `$(pgrep ...)`, `xargs`, wrappers, paths such as `/bin/kill`
 * and any second command leave a word this rejects.
 */
function plainKillPids(line: string): number[] | null {
	const words = rawWords(line);
	if (words[0] !== "kill") return null;
	let i = 1;
	if (words[i] === "-s" || words[i] === "-n") {
		if (!SIGNAL.test(words[i + 1] ?? "")) return null;
		i += 2;
	} else if (words[i]?.startsWith("-") && SIGNAL.test(words[i].slice(1))) i++;
	if (words[i] === "--") i++;
	const pids = words.slice(i);
	if (pids.length === 0 || !pids.every((p) => PID.test(p))) return null;
	return pids.map(Number);
}

/** Parent PID and start time (clock ticks after boot) of `pid`, or null when it is gone or unreadable. */
function procStat(pid: number, proc: string): { ppid: number; start: number } | null {
	try {
		const stat = readFileSync(`${proc}/${pid}/stat`, "utf8");
		// Field 2, the command name, is in parentheses and may hold spaces or `)`: count from the last `)`.
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		const ppid = Number(fields[1]); // field 4
		const start = Number(fields[19]); // field 22
		return Number.isInteger(ppid) && Number.isInteger(start) ? { ppid, start } : null;
	} catch {
		return null;
	}
}

/**
 * True when `pid` is a strict descendant of `ancestor` now: its parent chain
 * in /proc reaches `ancestor`. `ancestor` is not its own descendant. A process
 * reparented to init or a subreaper after its shell exited, a PID that does
 * not exist, and anything unreadable (no /proc: not Linux) are not.
 *
 * PID reuse inside the walk: every parent must have started no later than its
 * child. A parent that exited and whose PID was recycled while the walk ran
 * started after the child it now seems to parent, so the walk stops there
 * instead of splicing an unrelated process into the chain.
 */
export function isDescendant(pid: number, ancestor: number, proc = "/proc"): boolean {
	if (pid === ancestor) return false;
	let child = procStat(pid, proc);
	for (let hops = 0; child && child.ppid > 0 && hops < 1024; hops++) {
		const parent = procStat(child.ppid, proc);
		if (!parent || parent.start > child.start) return false;
		if (child.ppid === ancestor) return true;
		child = parent;
	}
	return false;
}

/**
 * process-guard allow: may `line` run without a prompt? Yes only when it is
 * one plain `kill` (plainKillPids) and every PID descends from `root` (this pi
 * process by default), read from /proc at the moment of the call. `root`
 * itself does not count, so the agent cannot end its own session unasked.
 */
export function ownPidKillAllowed(line: string, root: number = process.pid): boolean {
	const pids = plainKillPids(line);
	return pids !== null && pids.every((pid) => isDescendant(pid, root));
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

const RM_FLAG = /^(?:-[rRfvd]+|--(?:recursive|force|verbose|dir|one-file-system|preserve-root))$/;
const ABS_PATH = /^\/[A-Za-z0-9._@+/-]*$/;
/** Absolute, or relative and not starting with `-`. */
const ANY_PATH = /^(?:\/|[A-Za-z0-9._@+])[A-Za-z0-9._@+/-]*$/;

/**
 * The paths of `line` when its raw text, trimmed, is one plain `rm`: known
 * flags, an optional `--`, then only literal paths of safe characters
 * (`[A-Za-z0-9._@+/-]`, no `..` component). Words are split on spaces and tabs
 * only, so a newline, `;`, `&`, `|`, quote, `$`, backtick, backslash, glob or
 * `~` leaves a word that matches nothing. Else null. This reads the text, not
 * the parser's idea of the command: every allow below stands on it, so a
 * quoting or wrapper edge case the parser gets wrong cannot become an allow.
 */
function plainRmPaths(line: string, pathRe: RegExp): string[] | null {
	const words = rawWords(line);
	if (words[0] !== "rm") return null;
	let i = 1;
	while (i < words.length && RM_FLAG.test(words[i])) i++;
	if (words[i] === "--") i++;
	const paths = words.slice(i);
	if (paths.length === 0 || !paths.every((p) => pathRe.test(p) && !p.split("/").includes(".."))) return null;
	return paths;
}

/**
 * Tier 0 of risky-ops-guard: may this line run without a prompt? Yes only for
 * a single plain `rm` of literal absolute paths (see plainRmPaths) that, after
 * realpath (a missing target is judged by its nearest existing parent), lie
 * strictly inside a scratch root, never the root itself and not in a system
 * entry at its top (.X11-unix, systemd-private-*, tmux-*, ssh-*). Anything else,
 * sudo, `cd`, quotes, `&&` and every other operation included, gets no allow
 * here and prompts as it did before.
 */
export function scratchDeleteAllowed(line: string, env: NodeJS.ProcessEnv = process.env): boolean {
	const paths = plainRmPaths(line, ABS_PATH);
	if (!paths) return false;
	const roots = scratchRoots(env);
	return paths.every((t) => {
		const real = realish(t);
		return (
			real !== null &&
			roots.some((root) => real.startsWith(root + sep) && !SYSTEM_SCRATCH_ENTRY.test(real.slice(root.length + 1)))
		);
	});
}

/**
 * Deterministic backstop under a judge "allow" (and the gate before asking
 * it): true only for a single plain `rm` (plainRmPaths; paths may also be
 * relative, not starting with `-`) whose every target, resolved against `cwd`
 * with symlinks followed, lies strictly inside `cwd`, never `cwd` itself, and
 * has no `.git` path component. Refused outright: a `cwd` that is not
 * absolute, is `/`, the home directory or an ancestor of it, or has a `.git`
 * component. `env -C`, `cd`, `sudo`, quoting and multi-command lines never
 * match the plain form, so they never reach the judge.
 */
export function judgeAllowBackstop(line: string, cwd: string): boolean {
	const paths = plainRmPaths(line, ANY_PATH);
	if (!paths || !cwd.startsWith("/")) return false;
	const home = realpathOrNull(homedir()) ?? homedir();
	const here = realish(cwd);
	if (here === null || here === "/" || here === home || home.startsWith(here + sep) || here.split(sep).includes(".git")) return false;
	return paths.every((t) => {
		const real = realish(resolve(here, t));
		return real !== null && real.startsWith(here + sep) && !real.split(sep).includes(".git");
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
