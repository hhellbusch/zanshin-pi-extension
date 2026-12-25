/**
 * Guard decisions on real-looking bash commands. Offline: no Pi needed.
 * Run: node --experimental-strip-types --test scripts/shell-command.test.ts
 */
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { test } from "node:test";
import {
	commandsIn,
	detectForcePush,
	detectKill,
	detectPiPackageRemoval,
	detectRiskyOp,
	gitCommitDirs,
	splitCommands,
} from "../lib/shell-command.ts";

const flagged = (detect: (c: string) => unknown, cmds: string[]) => {
	for (const c of cmds) assert.ok(detect(c), `expected a hit: ${c}`);
};
const clean = (detect: (c: string) => unknown, cmds: string[]) => {
	for (const c of cmds) assert.ok(!detect(c), `expected no hit: ${c}`);
};

test("tokenizer keeps quoted text as one argument and drops redirects", () => {
	assert.deepEqual(splitCommands(`git commit -m "stop pkill; rm -rf /" 2>&1 > log.txt`), [
		["git", "commit", "-m", "stop pkill; rm -rf /"],
	]);
	assert.deepEqual(splitCommands("a && b || c | d; e & f"), [["a"], ["b"], ["c"], ["d"], ["e"], ["f"]]);
	assert.deepEqual(splitCommands("echo hi # pkill node"), [["echo", "hi"]]);
});

test("tokenizer follows substitutions and shell -c, skips heredoc data", () => {
	const names = (c: string) => commandsIn(c).map((argv) => argv[0]);
	assert.deepEqual(names(`echo "$(pkill x)" \`whoami\``), ["echo", "pkill", "whoami"]);
	assert.deepEqual(names(`sudo -u root bash -lc 'cd /tmp && killall node'`), ["bash", "cd", "killall"]);
	assert.deepEqual(names("cat > notes.md <<'EOF'\nrm -rf /\npkill node\nEOF\nls"), ["cat", "ls"]);
	assert.deepEqual(names("bash <<EOF\npkill node\nEOF"), ["bash", "pkill"]);
	assert.deepEqual(names("find . -name '*.tmp' -exec rm -rf {} \\;"), ["find", "rm"]);
	assert.deepEqual(names("lsof -ti:3000 | xargs -r kill -9"), ["lsof", "kill"]);
});

test("force push: real force pushes are caught", () => {
	assert.equal(detectForcePush("git push --force origin main"), "force-push to protected branch (main/master/develop/release)");
	assert.equal(detectForcePush("git push -f origin main"), "force-push to protected branch (main/master/develop/release)");
	assert.equal(detectForcePush("git push origin +main"), "force-push to protected branch (main/master/develop/release)");
	assert.equal(detectForcePush("git push --force-with-lease origin HEAD:release/1.2"), "force-push to protected branch (main/master/develop/release)");
	assert.equal(detectForcePush("git push --force-with-lease"), "force-push (may rewrite shared history)");
	assert.equal(detectForcePush("git push -uf origin feature/x"), "force-push (may rewrite shared history)");
	flagged(detectForcePush, ["cd repo && git -C sub push --force origin feature-f", "git push --force-with-lease=main:abc origin main"]);
});

test("force push: lookalikes are not", () => {
	clean(detectForcePush, [
		"git push origin my-f",
		"git push origin feature-f",
		'git commit -m "--force"',
		'git commit -m "git push --force origin main"',
		"git push origin main",
		"git push --follow-tags origin main",
		"git pull --rebase origin main",
	]);
});

test("process guard: kills by pattern, name or PID", () => {
	assert.equal(detectKill("pkill -f node"), "pkill (kills every process matching a pattern)");
	assert.equal(detectKill("kill 1234"), "kill -TERM 1234");
	assert.equal(detectKill("kill -15 1234"), "kill -15 1234");
	assert.equal(detectKill("kill -TERM 1234"), "kill -TERM 1234");
	assert.equal(detectKill("kill -SIGTERM 1234"), "kill -TERM 1234");
	assert.equal(detectKill("kill -s KILL 1234"), "kill -KILL 1234");
	assert.equal(detectKill("lsof -ti:3000 | xargs kill"), "kill -TERM (PIDs from stdin)");
	flagged(detectKill, ["killall node", "fuser -k 3000/tcp", "sudo pkill python", 'bash -c "pkill node"', "kill $PID"]);
});

test("process guard: quoted mentions, probes and own jobs pass", () => {
	clean(detectKill, [
		'git commit -m "fix: avoid broad pkill in cleanup"',
		"grep -rn pkill extensions/",
		"kill -0 1234",
		"kill -l",
		"kill $!",
		"kill -9 %1",
		"pgrep -f node",
		"fuser 3000/tcp",
	]);
});

test("risky ops: recursive deletes on paths are caught", () => {
	assert.equal(detectRiskyOp("rm -rf build/"), "rm -rf (recursive force delete)");
	assert.equal(detectRiskyOp("rm -r -f build/"), "rm -rf (recursive force delete)");
	assert.equal(detectRiskyOp("rm --recursive --force build/"), "rm -rf (recursive force delete)");
	assert.equal(detectRiskyOp("rm -r build/"), "rm -r (recursive delete)");
	flagged(detectRiskyOp, [
		"cd /tmp && sudo rm -fr data",
		"find . -type d -exec rm -rf {} +",
		"chmod -R 755 .",
		"chmod 0777 file",
		"dd if=img of=/dev/sda",
		"mkfs.ext4 /dev/sdb1",
		"truncate -s 0 app.log",
		"shred secrets.txt",
	]);
});

test("risky ops: git rm, grep patterns and heredoc bodies pass", () => {
	clean(detectRiskyOp, [
		"git rm -r --cached node_modules",
		'grep -rn "rm -rf" docs/',
		"cat > notes.md <<'EOF'\nNever run rm -rf / on a shared host.\nEOF",
		'git commit -m "docs: explain rm -rf risks"',
		"rm file.txt",
		"dd if=/dev/zero of=/dev/null count=1",
		"chmod 755 script.sh",
	]);
});

test("pi uninstall guard: remove and its alias, anywhere in the line", () => {
	flagged(detectPiPackageRemoval, [
		"pi remove npm:zanshin-pi-extension",
		"pi uninstall git:github.com/x/y",
		"pi remove -l ./ext",
		"cd ~ && pi uninstall zanshin",
		"PI_OFFLINE=1 pi remove zanshin",
	]);
	clean(detectPiPackageRemoval, ["pi mcp remove server", "pi list", 'echo "pi remove x"', "pip uninstall foo"]);
});

test("git commit dirs follow -C and cd", () => {
	assert.deepEqual(gitCommitDirs('git commit -m "x"', "/repo"), ["/repo"]);
	assert.deepEqual(gitCommitDirs('git -C sub commit -m "x"', "/repo"), ["/repo/sub"]);
	assert.deepEqual(gitCommitDirs("cd /other && git add -A && git commit -m x", "/repo"), ["/other"]);
	assert.deepEqual(gitCommitDirs("cd ~/w && git commit", "/repo"), [`${homedir()}/w`]);
	assert.deepEqual(gitCommitDirs('echo "git commit" && git status', "/repo"), []);
});
