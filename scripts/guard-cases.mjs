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
 * {leaky} and {clean} are repositories the runner makes: with a fake
 * credential staged, and with harmless text staged. The working directory is
 * {clean} unless the case says otherwise.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** pi guards the Claude Code hook also enforces. */
export const SHARED_GUARDS = ["risky-ops-guard", "process-guard", "git-force-push-guard", "secrets-guard"];

/** pi guards it does not, and why. Every bash guard is in one list or the other (guards-pi.test.mjs). */
export const PI_ONLY_GUARDS = {
	"pi-uninstall-guard": "protects the running pi session from losing its own guards",
	"url-commit-guard": "checks links, not safety; not ported",
	"relative-link-guard": "checks links, not safety; not ported",
};

const ask = (guard, ...commands) => commands.map((command) => ({ command, expect: "ask", guards: [guard] }));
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
	),
	...none("git push", "git push -u origin feature-f", "git push --follow-tags origin main", "git pull --rebase origin main"),
	...["git commit -m wip", "git add x && git commit -m wip", "git commit --amend --no-edit"].map((command) => ({
		command,
		cwd: "{leaky}",
		expect: "deny",
		guards: ["secrets-guard"],
	})),
	{ command: "git -C {leaky} commit -m wip", expect: "deny", guards: ["secrets-guard"] },
	{ command: "cd {leaky} && git commit -m wip", expect: "deny", guards: ["secrets-guard"] },
	{ command: "git status", cwd: "{leaky}", expect: "none", guards: [] },
	{ command: 'echo "git commit"', cwd: "{leaky}", expect: "none", guards: [] },
	...none("git commit -m wip", 'git commit -m "stop using pkill and rm -rf; never push --force"', "git -C /nonexistent commit -m x"),
	// more than one objection: all are named, and a deny wins
	{ command: "rm -rf build && pkill node", expect: "ask", guards: ["risky-ops-guard", "process-guard"] },
	{ command: "git commit --amend --no-edit && git push -f", expect: "ask", guards: ["git-force-push-guard"] },
	{ command: "rm -rf build && git commit -m x", cwd: "{leaky}", expect: "deny", guards: ["risky-ops-guard", "secrets-guard"] },
];

function repo(file, text) {
	const dir = mkdtempSync(join(tmpdir(), "zk-cases-"));
	const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	mkdirSync(join(dir, "conf"));
	writeFileSync(join(dir, "conf", file), text);
	git("add", "conf");
	return dir;
}

/** The table with its repositories made and its placeholders filled in. */
export function prepareCases() {
	const dirs = {
		// not a real key: the shape is what the scanner looks for
		"{leaky}": repo("app.env", `API=sk-proj-${"AbC123def456GHI789jkl012"}\n`),
		"{clean}": repo("app.env", "API=your-key-here\n"),
	};
	const fill = (s) => s.replace(/\{(?:leaky|clean)\}/g, (name) => dirs[name]);
	return CASES.map((c) => ({ ...c, command: fill(c.command), cwd: fill(c.cwd ?? "{clean}") }));
}
