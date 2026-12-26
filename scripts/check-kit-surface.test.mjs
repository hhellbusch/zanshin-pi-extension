/**
 * The kit reachability check must match whole file names: an orphaned
 * kit/STYLE.md is not "referenced" by WORKING-STYLE.md. Every L0 rule must
 * have a row in kit/L0-ENFORCERS.md.
 * Run: node --test scripts/check-kit-surface.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function copyTree() {
	const dir = mkdtempSync(join(tmpdir(), "zk-surface-"));
	cpSync(root, dir, { recursive: true, filter: (src) => !/[\\/](node_modules|\.git)$/.test(src) });
	return dir;
}

function run(dir) {
	return spawnSync(process.execPath, [join(root, "scripts", "check-kit-surface.mjs")], {
		env: { ...process.env, KIT_SURFACE_ROOT: dir },
		encoding: "utf8",
	});
}

function* walk(dir) {
	for (const e of readdirSync(dir)) {
		const p = join(dir, e);
		if (statSync(p).isDirectory()) yield* walk(p);
		else if (p.endsWith(".md") || p.endsWith(".ts")) yield p;
	}
}

test("an orphaned kit doc is flagged even when a longer name ends with it", () => {
	const dir = copyTree();
	try {
		assert.equal(run(dir).status, 0, "copy of the repo passes as-is");
		const scanned = ["skills", "extensions"].map((d) => [...walk(join(dir, d))]).flat();
		for (const p of [...scanned, join(dir, "README.md"), join(dir, "kit", "README.md")]) {
			const text = readFileSync(p, "utf8");
			// Drop references to STYLE.md but keep WORKING-STYLE.md.
			const next = text.replace(/(?<![\w.-])STYLE\.md(?![\w-])/g, "ELSEWHERE.txt");
			if (next !== text) writeFileSync(p, next);
		}
		const r = run(dir);
		assert.equal(r.status, 1);
		assert.match(r.stderr, /kit\/STYLE\.md: not referenced/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an L0 rule without an enforcer row, a stale row and an unknown guard are flagged", () => {
	const dir = copyTree();
	const l0 = join(dir, "kit", "L0.md");
	const table = join(dir, "kit", "L0-ENFORCERS.md");
	const [rules, rows] = [l0, table].map((p) => readFileSync(p, "utf8"));
	const failsWith = (pattern) => {
		const r = run(dir);
		assert.equal(r.status, 1);
		assert.match(r.stderr, pattern);
		writeFileSync(l0, rules);
		writeFileSync(table, rows);
	};
	try {
		writeFileSync(l0, `${rules.trimEnd()}\n- Always bring cake.\n`);
		failsWith(/no rows for the L0 rule "Always bring cake/);
		writeFileSync(l0, rules.replace(/^- A handoff states:.*$/m, ""));
		failsWith(/no L0 rule starts with "A handoff states:"/);
		writeFileSync(table, rows.replace("guard:risky-ops-guard", "guard:no-such-guard"));
		failsWith(/no extensions\/no-such-guard\.ts/);
		writeFileSync(table, rows.replace("eval:wrong-premise", "somebody"));
		failsWith(/"somebody" is not guard:NAME/);
		assert.equal(run(dir).status, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
