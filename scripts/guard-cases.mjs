/**
 * One table of commands and the decision every harness must reach on them.
 * scripts/guards-pi.test.mjs runs it through the pi extensions,
 * scripts/guard-hook.test.mjs through the Claude Code hook. A rule change that
 * reaches only one of them fails the other.
 *
 * Commands are only ever parsed, never run.
 *
 * expect: "none" (runs, subject to the harness's own permissions), "ask" (pi
 * dialog, Claude Code permission prompt) or "deny" (hard block).
 * guards: which guards object, by pi extension name.
 * {leaky}, {clean} and {dirty} are repositories the runner makes: a fake
 * credential staged; harmless text staged; nothing staged, but credentials in
 * a changed tracked file, an untracked and an ignored one. The working
 * directory is {clean} unless the case says otherwise.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-dirs.mjs";

/** pi guards the Claude Code hook also enforces. */
export const SHARED_GUARDS = ["risky-ops-guard", "process-guard", "git-force-push-guard", "secrets-guard"];

/** pi guards it does not, and why. Every bash guard is in one list or the other (guards-pi.test.mjs). */
export const PI_ONLY_GUARDS = {
	"pi-uninstall-guard": "protects the running pi session from losing its own guards",
	"url-commit-guard": "checks links, not safety; not ported",
	"relative-link-guard": "checks links, not safety; not ported",
};

const ask = (guard, ...commands) => commands.map((command) => ({ command, expect: "ask", guards: [guard] }));
/** A commit message in a heredoc, the way agents write them. */
const message = (open, body, close, rest = "") => `git commit -m "$(cat <<${open}\n${body}\n${close})"${rest}`;
const none = (...commands) => commands.map((command) => ({ command, expect: "none", guards: [] }));

export const CASES = [
	...ask(
		"risky-ops-guard",
		"rm -rf build/",
		"rm -r build",
		"rm -r -f build",
		"rm --recursive --force build",
		"rm -rf node_modules && npm ci",
		"cd /tmp && rm -rf x",
		"sudo rm -rf /tmp/x",
		'rm -rf "/tmp/x"',
		"rm -rf /tmp",
		"rm -rf /tmp/.X11-unix",
		"rm -rf /tmp/x/../../home/u",
		"rm -rf $DIR",
		"rm -rf ~/x",
		"r\\m -rf build",
		"find . -type d -exec rm -rf {} +",
		"ls | xargs rm -rf",
		'bash -c "rm -rf build"',
		"echo $(rm -rf build)",
		"bash <<EOF\nrm -rf build\nEOF",
		"env -S 'rm -rf build'",
		"chmod -R 755 .",
		"chmod 777 file",
		"chmod 0666 file",
		"shred -u key.txt",
		"dd if=img of=/dev/sda",
		"mkfs.ext4 /dev/sdb1",
		"truncate -s 0 app.log",
		"truncate --size=0 app.log",
		// text the shell does not read as quotes must not hide what follows
		message("'EOF'", "don't break", "EOF\n", " && rm -rf build"),
		message("EOF", 'a 6" pipe', "EOF\n", "; rm -rf build"),
		message("-'EOF'", "\tdon't", "\tEOF\n", " && rm -rf build"),
		message('"EOF"', "don't", "EOF", " && rm -rf build"),
		"x=$(cat <<A - <<'B'\ndon't\nA\nisn't\nB\n); rm -rf build",
		'echo "$(ls # don\'t\n)" && rm -rf build',
		"echo $'\\\\'; rm -rf build",
		'echo "$(printf $\'it\\\'s\')" && rm -rf build',
		// an unquoted heredoc runs its substitutions
		"cat <<EOF\nit's $(rm -rf build)\nEOF",
		message("EOF", "size `rm -rf build`", "EOF\n"),
		// other ways to write the same thing
		"find . -name '*.pyc' -delete",
		"echo 'rm -rf build' | sh",
		"printf 'cd x\\nrm -rf build\\n' | sudo bash -s",
		"cat <<'EOF' | bash\nrm -rf build\nEOF",
		"function clean { rm -rf build; }; clean",
		"trap 'rm -rf \"$tmp\"' EXIT",
		"chmod a+w f",
		"chmod o=rw f",
		"chmod u+x,o+w f",
		"sudo -E rm -rf build",
		"sudo -Eu root rm -rf build",
		"xargs -0 rm -rf",
		"xargs -0r -n1 rm -rf",
		"timeout --foreground 5 rm -rf build",
		"rm -rf /tmp 2>/dev/null",
		"rm -rf build 2>/dev/null",
		"rm -rf /tmp/x 2>/dev/null; rm -rf build",
	),
	...none(
		"ls -la",
		"npm test 2>&1 | tail -20",
		"rm file.txt",
		"rm -f file.txt",
		"rm -rf /tmp/zk-cases/x",
		"rm -rf -- /var/tmp/zk-cases",
		"git rm -r --cached node_modules",
		'grep -rn "rm -rf" docs/',
		"cat > notes.md <<'EOF'\nNever run rm -rf / or pkill node.\nEOF",
		"chmod 755 script.sh",
		"chmod +x script.sh",
		"dd if=/dev/zero of=/dev/null count=1",
		"truncate -s 10M disk.img",
		"rm -rf /tmp/zk-cases/x 2>/dev/null",
		message("'EOF'", '1) see "x; rm -rf build" now\n2) don\'t pkill node', "EOF\n"),
		message("EOF", "a) never `true` rm -rf; it's $(date)", "EOF\n", " && git push"),
		"cat <<'EOF'\n$(rm -rf build)\nEOF",
		"find . -name '*.pyc' -print",
		"echo 'rm -rf build' | grep rm",
		"echo hi | sh",
		"trap - EXIT",
		"chmod a-w f",
		"chmod u+w,go-w f",
		"chmod a+x f",
		"sudo -E grep -r 'rm -rf' .",
		"timeout --foreground 5 grep rm -rf",
		"xargs -0 grep rm -rf",
		"echo $((1<<2))",
	),
	...ask(
		"process-guard",
		"pkill -f node",
		"killall node",
		"fuser -k 3000/tcp",
		"kill 1234",
		"kill -9 1234",
		"kill $PID",
		"lsof -ti:3000 | xargs kill",
		"kill $(pgrep node)",
		"sudo pkill python",
	),
	...none("kill $!", "kill %1", "kill -0 1234", "kill -l", "pgrep -f node", "fuser 3000/tcp", 'git log --grep "pkill"'),
	...ask(
		"git-force-push-guard",
		"git push --force origin main",
		"git push -f",
		"git push --force-with-lease origin feature/x",
		"git push origin +main",
		"cd sub && git -C repo push -uf origin x",
		message("'EOF'", "don't break", "EOF\n", " && git push --force"),
		"git push --mirror",
		"git push --force -o --dry-run origin x",
		"git push --force --dry-run && git push --force",
	),
	...none("git push", "git push -u origin feature-f", "git push --follow-tags origin main", "git pull --rebase origin main", "git push --force --dry-run", "git push -fn"),
	...["git commit -m wip", "git add x && git commit -m wip", "git commit --amend --no-edit"].map((command) => ({
		command,
		cwd: "{leaky}",
		expect: "deny",
		guards: ["secrets-guard"],
	})),
	{ command: "git -C {leaky} commit -m wip", expect: "deny", guards: ["secrets-guard"] },
	{ command: "cd {leaky} && git commit -m wip", expect: "deny", guards: ["secrets-guard"] },
	{ command: "git -C {clean} commit -m a && git -C {leaky} commit -m b", expect: "deny", guards: ["secrets-guard"] },
	// a directory only the shell can work out: look in the current one as well
	...['cd "$(git rev-parse --show-toplevel)" && git commit -m x', 'git -C "$DIR" commit -m x'].map((command) => ({
		command,
		cwd: "{leaky}",
		expect: "deny",
		guards: ["secrets-guard"],
	})),
	// content the command itself stages
	...[
		"git commit -am x",
		"git commit --all -m x",
		"git commit -m x tracked.env",
		"git commit -m x -- tracked.env",
		"git add tracked.env && git commit -m x",
		"git add new.env && git commit -m x",
		"git add conf && git commit -m x",
		"git add . && git commit -m x",
		"git add -A && git commit -m x",
		"git add -u; git commit -m x",
		"git add *.env && git commit -m x",
		"git add -f ignored.env && git commit -m x",
		"cd conf && git add -A && git commit -m x",
		'git add tracked.env "$F" && git commit -m x', // one path is certain
		'git add "$F" && git commit -am x',
	].map((command) => ({ command, cwd: "{dirty}", expect: "deny", guards: ["secrets-guard"] })),
	// a path only the shell can work out: the whole tree is scanned, and a hit may not be part of the commit
	...[
		'git add "$F" && git commit -m x',
		"git add {new,tracked}.env && git commit -m x",
		"git add ~/x && git commit -m x",
		'for f in *.env; do git add "$f"; done; git commit -m x',
		"git ls-files -o | xargs git add && git commit -m x",
		'git commit -m x "$F"',
		"git commit -m x --pathspec-from-file=list",
	].map((command) => ({ command, cwd: "{dirty}", expect: "ask", guards: ["secrets-guard"] })),
	{ command: 'git add "$F" && git commit -m x', expect: "none", guards: [] },
	...[
		"git commit -m x",
		"git commit -m -a",
		"git add README.md && git commit -m x",
		"git add old.env && git commit -m x", // its old credential is in history already
		"git commit -m x && git add new.env",
		"git add new.env",
	].map((command) => ({ command, cwd: "{dirty}", expect: "none", guards: [] })),
	{ command: "git status", cwd: "{leaky}", expect: "none", guards: [] },
	{ command: 'echo "git commit"', cwd: "{leaky}", expect: "none", guards: [] },
	...none("git commit -m wip", 'git commit -m "stop using pkill and rm -rf; never push --force"', "git -C /nonexistent commit -m x"),
	// more than one objection: all are named, and a deny wins
	{ command: "rm -rf build && pkill node", expect: "ask", guards: ["risky-ops-guard", "process-guard"] },
	{ command: "git commit --amend --no-edit && git push -f", expect: "ask", guards: ["git-force-push-guard"] },
	{ command: "rm -rf build && git commit -m x", cwd: "{leaky}", expect: "deny", guards: ["risky-ops-guard", "secrets-guard"] },
];

function repo(files) {
	const dir = tempDir("zk-cases-");
	const git = (...args) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: dir, stdio: "pipe" });
	const write = (list) => {
		for (const [file, text] of Object.entries(list)) writeFileSync(join(dir, file), text);
	};
	git("init", "-q", "-b", "main");
	mkdirSync(join(dir, "conf"));
	write(files);
	git("add", ".");
	return { dir, git, write };
}

/** Not a real key: the shape is what the scanner looks for. */
export const FAKE_KEY = `sk-proj-${"AbC123def456GHI789jkl012"}`;

/** The table with its repositories made and its placeholders filled in. */
export function prepareCases() {
	const dirty = repo({ "README.md": "x\n", "tracked.env": "A=1\n", "old.env": `API=${FAKE_KEY}\n`, ".gitignore": "ignored.env\n" });
	dirty.git("commit", "-qm", "init");
	dirty.write({
		"README.md": "y\n",
		"tracked.env": `API=${FAKE_KEY}\n`,
		"old.env": `API=${FAKE_KEY}\nB=2\n`,
		"new.env": `API=${FAKE_KEY}\n`,
		"ignored.env": `API=${FAKE_KEY}\n`,
		"conf/new.env": `API=${FAKE_KEY}\n`,
	});
	const dirs = {
		"{leaky}": repo({ "conf/app.env": `API=${FAKE_KEY}\n` }).dir,
		"{clean}": repo({ "conf/app.env": "API=your-key-here\n" }).dir,
		"{dirty}": dirty.dir,
	};
	const fill = (s) => s.replace(/\{(?:leaky|clean|dirty)\}/g, (name) => dirs[name]);
	return CASES.map((c) => ({ ...c, command: fill(c.command), cwd: fill(c.cwd ?? "{clean}") }));
}
