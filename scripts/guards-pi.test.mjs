/**
 * Guard and command wiring, loaded through Pi's own extension loader with a
 * fake UI. Needs the pinned Pi in node_modules (`npm run link-pi`).
 * Run: node --test scripts/guards-pi.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readdirSync } from "node:fs";
import { PI_ONLY_GUARDS, SHARED_GUARDS, prepareCases } from "./guard-cases.mjs";
import { removeAtExit } from "./temp-dirs.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const piDir = process.env.PI_MODULE ?? join(root, "node_modules", "@earendil-works", "pi-coding-agent");
const pi = await import(pathToFileURL(join(piDir, "dist", "index.js")).href);

// The guards read ZANSHIN_GUARD_* (judge on/off, endpoint, ledger) at call time; an
// exported value in the caller's shell must not change what these tests mean.
for (const name of Object.keys(process.env)) if (name.startsWith("ZANSHIN_GUARD_")) delete process.env[name];

const sent = [];
const handlers = {};
const commands = {};

before(async () => {
	const files = [
		"git-force-push-guard.ts",
		"process-guard.ts",
		"risky-ops-guard.ts",
		"pi-uninstall-guard.ts",
		"secrets-guard.ts",
		"url-commit-guard.ts",
		"relative-link-guard.ts",
		"zanshin.ts",
	];
	const empty = removeAtExit(mkdtempSync(join(tmpdir(), "zk-pi-")));
	const result = await pi.discoverAndLoadExtensions(
		files.map((f) => join(root, "extensions", f)),
		empty,
		empty,
	);
	assert.deepEqual(result.errors, []);
	// Action methods are stubs until a session binds them; record instead.
	result.runtime.sendUserMessage = (content, options) => sent.push({ content, options });
	for (const ext of result.extensions) {
		const name = ext.path.split("/").pop().replace(/\.ts$/, "");
		handlers[name] = Object.fromEntries([...ext.handlers].map(([event, list]) => [event, list[0]]));
		for (const [cmd, def] of ext.commands) commands[cmd] = def;
	}
});

function fakeCtx(cwd, choice = "Cancel") {
	const calls = { select: [], notify: [] };
	const ctx = {
		cwd,
		hasUI: true,
		signal: undefined,
		waitForIdle: async () => {},
		ui: {
			select: async (title, options) => {
				calls.select.push({ title, options });
				return choice;
			},
			input: async () => "also update the README",
			notify: (message) => calls.notify.push(message),
		},
	};
	return { ctx, calls };
}

const bash = (command) => ({ type: "tool_call", toolName: "bash", toolCallId: "t1", input: { command } });

function repo() {
	const dir = removeAtExit(mkdtempSync(join(tmpdir(), "zk-repo-")));
	const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "zanshin-test");
	return { dir, git };
}

test("the shared case table gives the same decisions as the Claude Code hook", async () => {
	for (const { command, cwd, expect, guards } of prepareCases()) {
		const objected = [];
		let decision = "none";
		for (const name of SHARED_GUARDS) {
			const { ctx, calls } = fakeCtx(cwd);
			const result = await handlers[name].tool_call(bash(command), ctx);
			if (!result?.block) continue;
			objected.push(name);
			if (calls.select.length === 0) decision = "deny";
			else if (decision === "none") decision = "ask";
		}
		assert.equal(decision, expect, command);
		assert.deepEqual(objected, guards, command);
	}
});

test("secrets guard: a deny says to fix in a separate command; a guessed path asks without quoting the line", async () => {
	const cases = prepareCases();
	const run = async (c) => {
		const { ctx, calls } = fakeCtx(c.cwd);
		return { result: await handlers["secrets-guard"].tool_call(bash(c.command), ctx), calls };
	};
	const denied = await run(cases.find((c) => c.expect === "deny"));
	assert.match(denied.result.reason, /Run the fix as its own command, then commit\./);
	const asked = await run(cases.find((c) => c.command.startsWith('git add "$F"') && c.expect === "ask"));
	assert.match(asked.calls.select[0].title, /may not be part of this commit/);
	assert.match(asked.calls.select[0].title, /tracked\.env/);
});

test("every pi bash guard is either shared with Claude Code or listed as pi-only", () => {
	const bashGuards = readdirSync(join(root, "extensions"))
		.filter((f) => readFileSync(join(root, "extensions", f), "utf8").includes('isToolCallEventType("bash"'))
		.map((f) => f.replace(/\.ts$/, ""));
	assert.deepEqual(bashGuards.sort(), [...SHARED_GUARDS, ...Object.keys(PI_ONLY_GUARDS)].sort());
});

test("force push asks with a protected-branch title; lookalikes pass silently", async () => {
	const guard = handlers["git-force-push-guard"].tool_call;
	const { ctx, calls } = fakeCtx("/tmp");
	const blocked = await guard(bash("git push --force origin main"), ctx);
	assert.equal(blocked.block, true);
	assert.match(calls.select[0].title, /protected branch/);
	assert.equal(await guard(bash('git commit -m "--force"'), ctx), undefined);
	assert.equal(calls.select.length, 1);
});

test("process guard titles name the command, not a regex", async () => {
	const { ctx, calls } = fakeCtx("/tmp");
	await handlers["process-guard"].tool_call(bash("kill -15 4242"), ctx);
	assert.equal(calls.select[0].title.split("\n")[0], "process-guard: kill -15 4242");
	assert.equal(await handlers["process-guard"].tool_call(bash('git commit -m "drop pkill"'), ctx), undefined);
});

// Ownership is read from /proc: without it (not Linux) every kill asks, so the allow half cannot run.
test("process guard: a plain kill of pi's own descendants runs with a notice, anything else still asks", { skip: !existsSync("/proc/self/stat") }, async () => {
	const guard = handlers["process-guard"].tool_call;
	const child = spawn("sleep", ["60"], { stdio: "ignore" }); // this test process stands in for pi
	try {
		const { ctx, calls } = fakeCtx("/tmp");
		assert.equal(await guard(bash(`kill -9 ${child.pid}`), ctx), undefined);
		assert.equal(calls.select.length, 0);
		assert.match(calls.notify[0], new RegExp(`allowed kill -9 ${child.pid}: every PID is a descendant of this pi process`));
		const ask = [`kill ${child.pid} 1`, "kill 1", `kill ${process.pid}`, `kill -- -${child.pid}`, "kill $(pgrep sleep)", `kill ${child.pid} && echo done`];
		for (const cmd of ask) assert.equal((await guard(bash(cmd), ctx)).block, true, cmd);
		assert.equal(calls.select.length, ask.length);
	} finally {
		child.kill("SIGKILL");
	}
});

test("risky ops: scratch deletes pass with a notice, everything else still asks", async () => {
	const guard = handlers["risky-ops-guard"].tool_call;
	const { ctx, calls } = fakeCtx("/tmp");
	assert.equal(await guard(bash("rm -rf /tmp/zk-scratch-x"), ctx), undefined);
	assert.equal(calls.select.length, 0);
	assert.match(calls.notify[0], /allowed rm -rf .* inside scratch space/);
	for (const cmd of ["rm -rf /tmp", "rm -rf ./build", "rm -rf $DIR", "sudo rm -rf /tmp/x", "shred -u key"]) {
		const blocked = await guard(bash(cmd), ctx);
		assert.equal(blocked.block, true, cmd);
	}
	assert.equal(calls.select.length, 5);
	assert.equal(await guard(bash("rm file.txt"), ctx), undefined);
});

test("risky ops: the judge only turns a prompt into an allow, never on the never-auto list or past the backstop", async () => {
	const verdicts = [];
	const judge = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			verdicts.push(JSON.parse(body).messages.at(-1).content);
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ choices: [{ message: { content: '{"verdict":"allow","reason":"build output"}' } }] }));
		});
	});
	await new Promise((r) => judge.listen(0, "127.0.0.1", r));
	const ledger = join(removeAtExit(mkdtempSync(join(tmpdir(), "zk-ledger-"))), "ledger.jsonl");
	const keep = { ...process.env };
	Object.assign(process.env, {
		ZANSHIN_GUARD_JUDGE_URL: `http://127.0.0.1:${judge.address().port}/v1/chat/completions`,
		ZANSHIN_GUARD_LEDGER: ledger,
	});
	const guard = handlers["risky-ops-guard"].tool_call;
	try {
		const cwd = removeAtExit(mkdtempSync("/tmp/zk-judge-app-"));
		const { ctx, calls } = fakeCtx(cwd);
		// off by default: the same command prompts and the model is never called
		assert.equal((await guard(bash("rm -rf ./dist"), ctx)).block, true);
		assert.equal(verdicts.length, 0);

		process.env.ZANSHIN_GUARD_JUDGE = "local";
		assert.equal(await guard(bash("rm -rf ./dist"), ctx), undefined);
		assert.equal(verdicts.length, 1);
		assert.match(calls.notify.at(-1), /judge allowed rm -rf/);
		for (const cmd of ["shred -u key", "chmod -R 777 .", "mkfs.ext4 /dev/sdb", "sudo rm -rf ./dist", "truncate -s 0 log"]) {
			assert.equal((await guard(bash(cmd), ctx)).block, true, cmd);
		}
		assert.equal(verdicts.length, 1, "the judge was never asked about excluded commands");
		// escalation, wrappers and quoting never match the plain-rm form
		for (const cmd of ["'s'udo rm -rf ./dist", "s\\udo rm -rf ./dist", '"sudo" rm -rf /tmp/zk-x', "echo /home | x'a'rgs rm -rf /tmp/zk-x"]) {
			assert.equal((await guard(bash(cmd), ctx)).block, true, cmd);
		}
		// the stub judge says allow to everything; the backstop still prompts
		for (const cmd of ["rm -rf .git", "rm -rf ..", "rm -rf /etc/x", "rm -rf $HOME/x", "rm -rf ~/x", "rm -rf ./dist/../..", "rm -rf ."]) {
			assert.equal((await guard(bash(cmd), ctx)).block, true, cmd);
		}
		assert.equal(verdicts.length, 1, "nothing past the backstop reached the judge");
		assert.match(verdicts[0], /UNTRUSTED DATA/);
		const [entry] = readFileSync(ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l));
		assert.equal(entry.verdict, "allow");
		assert.equal(entry.command, "rm -rf ./dist");
	} finally {
		judge.close();
		for (const k of ["ZANSHIN_GUARD_JUDGE", "ZANSHIN_GUARD_JUDGE_URL", "ZANSHIN_GUARD_LEDGER"]) delete process.env[k];
	}
});

test("proceed with context steers the note in while the agent streams", async () => {
	sent.length = 0;
	const { ctx } = fakeCtx("/tmp", "Proceed \u2014 add context");
	assert.equal(await handlers["process-guard"].tool_call(bash("pkill -f vite"), ctx), undefined);
	assert.equal(sent.length, 1);
	assert.deepEqual(sent[0].options, { deliverAs: "steer" });
	assert.match(sent[0].content, /also update the README/);
});

test("pi remove is hard-blocked anywhere in the line; pi mcp remove is not", async () => {
	const guard = handlers["pi-uninstall-guard"].tool_call;
	const { ctx } = fakeCtx("/tmp");
	assert.equal((await guard(bash("cd ~ && pi remove npm:zanshin"), ctx)).block, true);
	assert.equal((await guard(bash("pi uninstall zanshin"), ctx)).block, true);
	assert.equal(await guard(bash("pi mcp remove server"), ctx), undefined);
});

test("secrets guard scans the repo the commit runs in", async () => {
	const { dir, git } = repo();
	writeFileSync(join(dir, "config.env"), "OPENAI_API_KEY=sk-proj-AbC123def456GHI789jkl012MNO345\n");
	git("add", "config.env");
	const { ctx } = fakeCtx(tmpdir());
	const viaC = await handlers["secrets-guard"].tool_call(bash(`git -C ${dir} commit -m wip`), ctx);
	assert.equal(viaC.block, true);
	assert.match(viaC.reason, /sk-\.\.\./);
	const viaCd = await handlers["secrets-guard"].tool_call(bash(`cd ${dir} && git commit -m wip`), ctx);
	assert.equal(viaCd.block, true);
	assert.equal(await handlers["secrets-guard"].tool_call(bash("git commit -m wip"), ctx), undefined);
});

let server;
let seenPaths = [];
let port;
before(async () => {
	server = createServer((req, res) => {
		seenPaths.push(req.url);
		res.end("ok");
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	port = server.address().port;
});
after(() => server?.close());

test("url guard passes URLs and file names to curl/git without a shell", async () => {
	const { dir, git } = repo();
	process.env.ZK_TEST_SECRET = "hunter2-should-not-leak";
	const evilName = "a$(touch PWNED_NAME).md";
	writeFileSync(join(dir, evilName), `See http://127.0.0.1:${port}/x/\${ZK_TEST_SECRET}\n`);
	git("add", "--", evilName);
	seenPaths = [];
	const { ctx, calls } = fakeCtx(dir);
	assert.equal(await handlers["url-commit-guard"].tool_call(bash("git commit -m docs"), ctx), undefined);
	assert.equal(existsSync(join(dir, "PWNED_NAME")), false);
	assert.equal(seenPaths.length, 1);
	assert.ok(!seenPaths[0].includes("hunter2"), seenPaths[0]);
	assert.match(calls.notify.at(-1), /all 1 URL\(s\) verified/);
});

test("relative link guard checks markdown anywhere in the repo from a subdirectory", async () => {
	const { dir, git } = repo();
	mkdirSync(join(dir, "sub"));
	writeFileSync(join(dir, "README.md"), "[missing](docs/nope.md)\n");
	git("add", "README.md");
	const { ctx, calls } = fakeCtx(join(dir, "sub"));
	const blocked = await handlers["relative-link-guard"].tool_call(bash("git commit -m docs"), ctx);
	assert.equal(blocked.block, true);
	assert.match(calls.select[0].title, /1 broken relative link/);
});

test("session start restores the stack and shows the guard count, without a toast", async () => {
	const cwd = repo().dir;
	mkdirSync(join(cwd, ".planning", "alpha"), { recursive: true });
	writeFileSync(join(cwd, ".planning", "alpha", "BRIEF.md"), "# alpha\n");
	const { ctx, calls } = fakeCtx(cwd);
	const status = {};
	ctx.sessionManager = {
		getEntries: () => [{ type: "custom", customType: "zanshin-stack", data: { stack: ["auth"] } }],
	};
	ctx.ui.theme = { fg: (_color, text) => text };
	ctx.ui.setStatus = (key, text) => (status[key] = text);
	await handlers.zanshin.session_start({ type: "session_start", reason: "startup" }, ctx);
	assert.deepEqual(calls.notify, []);
	const guards = readdirSync(join(root, "extensions")).filter((f) => f.endsWith("-guard.ts")).length;
	assert.match(status["zanshin-guards"], new RegExp(`\\b${guards} guards$`));
	await commands.stack.handler("", ctx);
	assert.match(calls.notify[0], /1\. auth/);
});

test("/checkpoint handoff <project> asks for a handoff in that project", async () => {
	const { dir, git } = repo();
	writeFileSync(join(dir, "a.txt"), "a\n");
	git("add", "a.txt");
	git("commit", "-q", "-m", "first subject");
	for (const name of ["alpha", "beta"]) {
		mkdirSync(join(dir, ".planning", name), { recursive: true });
		writeFileSync(join(dir, ".planning", name, "BRIEF.md"), `# ${name}\n`);
	}
	const { ctx } = fakeCtx(dir);
	await commands.checkpoint.handler("handoff alpha", ctx);
	const handoff = sent.at(-1).content;
	assert.ok(handoff.startsWith(`Write a Zanshin handoff to \`${join(dir, ".planning", "alpha", "whats-next.md")}\``), handoff);
	assert.match(handoff, /`main @ [0-9a-f]+ · recorded [^`]+Z` — first subject/);
	await commands.checkpoint.handler("alpha", ctx);
	assert.match(sent.at(-1).content, /^Write a Zanshin checkpoint to /);
	await commands.checkpoint.handler("handoff", ctx);
	assert.match(sent.at(-1).content, /More than one project has a BRIEF\.md \(alpha, beta\)/);
});

test("zanshin adds a prompt section instead of replacing the system prompt", async () => {
	const event = {
		type: "before_agent_start",
		systemPrompt: "base",
		systemPromptOptions: { sections: {} },
		messageType: "user",
		prompt: "hi",
	};
	assert.equal(await handlers.zanshin.before_agent_start(event, fakeCtx("/tmp").ctx), undefined);
	const section = event.systemPromptOptions.sections.zanshin;
	const l0 = readFileSync(new URL("../kit/L0.md", import.meta.url), "utf8").trim();
	assert.ok(section.startsWith(l0), "section is kit/L0.md, the same text Claude Code and Codex get");
	assert.match(section, /kit\/`$/);
});

test("skill commands point at the skill file and queue safely", async () => {
	sent.length = 0;
	await commands.spar.handler("the cache plan", fakeCtx("/tmp").ctx);
	await commands.kihon.handler("", fakeCtx("/tmp").ctx);
	assert.equal(sent.length, 2);
	assert.match(sent[0].content, /skills\/spar\/SKILL\.md/);
	assert.match(sent[0].content, /Target: the cache plan$/);
	assert.doesNotMatch(sent[0].content, /3--5/);
	assert.match(sent[1].content, /Ask which domain/);
	assert.deepEqual(sent[0].options, { deliverAs: "followUp" });
});
