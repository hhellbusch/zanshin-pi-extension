/**
 * Guard and command wiring, loaded through Pi's own extension loader with a
 * fake UI. Needs the pinned Pi in node_modules (`npm run link-pi`).
 * Run: node --test scripts/guards-pi.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const piDir = process.env.PI_MODULE ?? join(root, "node_modules", "@earendil-works", "pi-coding-agent");
const pi = await import(pathToFileURL(join(piDir, "dist", "index.js")).href);

const sent = [];
const handlers = {};
const commands = {};

before(async () => {
	const files = [
		"git-force-push-guard.ts",
		"process-guard.ts",
		"pi-uninstall-guard.ts",
		"secrets-guard.ts",
		"url-commit-guard.ts",
		"relative-link-guard.ts",
		"zanshin.ts",
	];
	const empty = mkdtempSync(join(tmpdir(), "zk-pi-"));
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
	const dir = mkdtempSync(join(tmpdir(), "zk-repo-"));
	const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "zanshin-test");
	return { dir, git };
}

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
