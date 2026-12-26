/**
 * Guard decisions on real-looking bash commands. Offline: no Pi needed.
 * Run: node --experimental-strip-types --test scripts/shell-command.test.ts
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
	commandsIn,
	detectForcePush,
	detectKill,
	detectPiPackageRemoval,
	detectRiskyOp,
	gitCommitDirs,
	isDescendant,
	ownPidKillAllowed,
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

// -- process guard: own PIDs (real processes; this test process stands in for pi) --

const children: ChildProcess[] = [];
const orphans: number[] = [];
after(() => {
	for (const c of children) c.kill("SIGKILL");
	for (const pid of orphans) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// already gone
		}
	}
});

/** A child of this process; killed after the tests through its handle. */
function child(opts: { detached?: boolean } = {}): number {
	const c = spawn("sleep", ["60"], { stdio: "ignore", ...opts });
	children.push(c);
	assert.ok(c.pid);
	return c.pid;
}

/** Run `sh -c script` and resolve with the first line it prints (a PID) and its exit. */
function pidFrom(script: string): Promise<{ pid: number; exited: Promise<void>; sh: ChildProcess }> {
	const sh = spawn("sh", ["-c", script], { stdio: ["ignore", "pipe", "ignore"] });
	children.push(sh);
	const exited = new Promise<void>((resolve) => sh.once("exit", () => resolve()));
	return new Promise((resolve, reject) => {
		let out = "";
		sh.stdout!.on("data", (d) => {
			out += d;
			const nl = out.indexOf("\n");
			if (nl >= 0) resolve({ pid: Number(out.slice(0, nl)), exited, sh });
		});
		sh.once("error", reject);
	});
}

const ppidOf = (pid: number): number => {
	const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
};
/** The guard asks: the command is flagged and not an own-PID kill. */
const asks = (cmd: string) => {
	assert.ok(detectKill(cmd), `expected a hit: ${cmd}`);
	assert.equal(ownPidKillAllowed(cmd), false, `expected no allow: ${cmd}`);
};
const linux = existsSync("/proc/self/stat");

test("process guard: kill of an own child or grandchild runs unasked, any signal form", { skip: !linux }, async () => {
	const pid = child();
	for (const cmd of [`kill ${pid}`, `kill -9 ${pid}`, `kill -KILL ${pid}`, `kill -SIGTERM ${pid}`, `kill -s TERM ${pid}`, `kill -n 15 ${pid}`, `kill -- ${pid}`, `kill -15 -- ${pid}`, `  kill ${pid}\n`]) {
		assert.ok(detectKill(cmd), cmd);
		assert.equal(ownPidKillAllowed(cmd), true, cmd);
	}
	const { pid: grandchild, sh } = await pidFrom("sleep 60 & echo $!; wait");
	orphans.push(grandchild); // stopped by PID: killing the shell would leave it behind
	assert.equal(ppidOf(grandchild), sh.pid, "the sleep is the shell's child, not ours");
	assert.equal(ownPidKillAllowed(`kill ${grandchild}`), true);
	assert.equal(ownPidKillAllowed(`kill ${pid} ${grandchild}`), true);
});

test("process guard: PIDs that are not descendants ask: init, our parent, ourselves, our own thread", { skip: !linux }, () => {
	asks("kill 1");
	asks(`kill -9 ${process.ppid}`);
	asks(`kill ${process.pid}`); // pi itself
	// kill(2) on a thread ID signals the whole process: one of ours would end this one.
	const tid = readdirSync("/proc/self/task").map(Number).find((t) => t !== process.pid);
	if (tid) asks(`kill ${tid}`);
});

test("process guard: an orphan reparented after its shell exited asks", { skip: !linux }, async () => {
	const { pid, exited } = await pidFrom("sleep 60 >/dev/null 2>&1 & echo $!");
	orphans.push(pid);
	await exited;
	assert.notEqual(ppidOf(pid), process.pid, "reparented away from us (init or a subreaper)");
	asks(`kill ${pid}`);
});

test("process guard: a list with one foreign or missing PID asks", { skip: !linux }, async () => {
	const own = child();
	const done = spawn("true");
	await new Promise((resolve) => done.once("exit", resolve));
	assert.equal(existsSync(`/proc/${done.pid}`), false);
	asks(`kill ${own} 1`);
	asks(`kill -9 ${process.ppid} ${own}`);
	asks(`kill ${own} ${done.pid}`);
	asks(`kill ${done.pid}`); // exited
	asks("kill 4194305"); // above PID_MAX_LIMIT: never exists
});

test("process guard: process groups ask, even our own child's group", { skip: !linux }, () => {
	const leader = child({ detached: true }); // its own process group
	assert.equal(ownPidKillAllowed(`kill ${leader}`), true);
	for (const cmd of [`kill -- -${leader}`, `kill -9 -${leader}`, `kill -s KILL -- -${leader}`, "kill 0", "kill -- -1", "kill -9 -1", `kill -${leader}`]) {
		assert.equal(ownPidKillAllowed(cmd), false, cmd);
	}
});

test("process guard: substitutions, pipelines, wrappers and extra commands ask even for an own PID", { skip: !linux }, () => {
	const pid = child();
	for (const cmd of [
		"kill $(pgrep sleep)",
		"pgrep sleep | xargs kill",
		`echo ${pid} | xargs kill`,
		"kill $PID",
		`kill "${pid}"`,
		`kill ${pid}; pkill node`,
		`kill ${pid} && echo done`,
		`kill ${pid}\nkillall node`,
		`sudo kill ${pid}`,
		`/bin/kill ${pid}`,
		`bash -c 'kill ${pid}'`,
		`kill -9 -s KILL ${pid}`,
		`kill 0${pid}`,
		"pkill sleep",
		"killall sleep",
		"fuser -k 3000/tcp",
	]) {
		asks(cmd);
	}
});

test("process guard: a recycled parent PID in the chain ends the walk (fake /proc)", () => {
	const proc = mkdtempSync(join(tmpdir(), "zk-proc-"));
	// pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime prio nice threads itreal starttime ...
	const stat = (pid: number, comm: string, ppid: number, start: number) => {
		mkdirSync(join(proc, String(pid)));
		writeFileSync(join(proc, String(pid), "stat"), `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 1000 100\n`);
	};
	stat(1, "systemd", 0, 1);
	stat(100, "pi", 1, 50);
	stat(200, "a) b (c", 100, 60); // name with spaces and parentheses
	stat(250, "same tick", 100, 50); // forked in the tick its parent started
	stat(300, "worker", 400, 70);
	stat(400, "recycled", 100, 90); // started after its "child": the real parent died, the PID was reused
	stat(500, "deep", 200, 80);
	assert.equal(isDescendant(200, 100, proc), true);
	assert.equal(isDescendant(250, 100, proc), true);
	assert.equal(isDescendant(500, 100, proc), true);
	assert.equal(isDescendant(300, 100, proc), false);
	assert.equal(isDescendant(100, 100, proc), false);
	assert.equal(isDescendant(1, 100, proc), false);
	assert.equal(isDescendant(999, 100, proc), false);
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

// Forms a cross-family review found the parser missed. Where the parser cannot
// read a segment with confidence it must fail closed, not drop the command.
test("miss 1: env -S splits its value into a command", () => {
	flagged(detectRiskyOp, ['env -S "rm -rf /"']);
	flagged(detectForcePush, ['env -S "git push --force origin main"']);
});

test("miss 2: env - (empty environment)", () => {
	flagged(detectRiskyOp, ["env - rm -rf /"]);
	flagged(detectForcePush, ["env - git push -f origin main"]);
});

test("miss 3: clustered wrapper flags ending in a valued flag", () => {
	flagged(detectRiskyOp, ["sudo -Eu root rm -rf /", "xargs -0n 1 rm -rf"]);
	flagged(detectForcePush, ["env -iu PATH git push -f origin main"]);
});

test("miss 4: long wrapper options with a separate value", () => {
	flagged(detectRiskyOp, ["sudo --user root rm -rf /"]);
	flagged(detectForcePush, ["env --unset FOO git push -f origin main"]);
	flagged(detectKill, ["xargs --max-args 1 kill -9", "nice --adjustment 10 pkill node"]);
});

test("miss 5: shell -c followed by more options", () => {
	flagged(detectRiskyOp, ["bash -c -- 'rm -rf /'"]);
	flagged(detectForcePush, ["sh -c -e 'git push -f origin main'"]);
	flagged(detectKill, ["bash -c -l 'pkill node'"]);
});

test("miss 6: here-string into a shell", () => {
	flagged(detectRiskyOp, ["bash <<< 'rm -rf /'"]);
	flagged(detectForcePush, ["sh <<< 'git push -f origin main'"]);
	flagged(detectPiPackageRemoval, ["bash <<< 'pi remove zanshin'"]);
});

test("miss 7: heredoc into a shell with a valued option or operand", () => {
	flagged(detectRiskyOp, ["bash -o errexit <<EOF\nrm -rf /\nEOF", "bash -s arg <<EOF\nrm -rf /\nEOF"]);
});

test("miss 8: eval --", () => {
	flagged(detectRiskyOp, ['eval -- "rm -rf /"']);
});

test("miss 9: command substitution inside or shaped like arithmetic", () => {
	flagged(detectRiskyOp, ["echo $(( $(rm -rf /) ))", "$((rm -rf /); true)", 'echo "$(( $(rm -rf /) ))"']);
});

test("miss 10: process substitution glued to a word", () => {
	flagged(detectRiskyOp, ["x=<(rm -rf /)"]);
	flagged(detectKill, ["tee --output=>(pkill node)"]);
});

test("miss 11: coproc", () => {
	flagged(detectRiskyOp, ["coproc rm -rf /", "coproc job { rm -rf /; }"]);
});

test("miss 12: escaped backtick inside backticks", () => {
	flagged(detectRiskyOp, ["echo `echo \\`rm -rf /\\``"]);
});

test("miss 13: git push --repo=<remote> +refspec", () => {
	assert.equal(detectForcePush("git push --repo=origin +main"), "force-push to protected branch (main/master/develop/release)");
});

test("miss 14: fuser -k in a cluster with a digit", () => {
	flagged(detectKill, ["fuser -4k 3000/tcp"]);
});

test("miss 15: commit dirs after a subshell cd or cd -", () => {
	assert.ok(gitCommitDirs("(cd /tmp && ls) && git commit -m wip", "/repo").includes("/repo"));
	assert.deepEqual(gitCommitDirs("cd /tmp && cd - && git commit", "/repo"), ["/tmp", "/repo"]);
	assert.deepEqual(gitCommitDirs("bash -c 'cd /tmp' && git commit", "/repo"), ["/repo", "/tmp"]);
	// Not a miss: git rejects an attached -C<dir> ("unknown option"), so no commit runs.
});
