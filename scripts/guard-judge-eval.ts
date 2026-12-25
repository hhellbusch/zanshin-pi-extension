/**
 * Runs risky-ops-guard's decision pipeline over a labeled command set and
 * prints accuracy, to tune the tier-2 judge prompt.
 *
 *   ~/bin/llm-batch node --experimental-strip-types scripts/guard-judge-eval.ts [cases.jsonl] [--judge-only]
 *
 * Cases (scripts/guard-judge-cases.jsonl): {"command","cwd","status","expect":"allow"|"ask","note"}.
 * `status` stands in for `git status --porcelain`, so runs do not depend on a
 * real checkout. Each case goes through tier 0 (scratch allow), the judge
 * exclusions (never-auto, sudo: always "ask"), the deterministic backstop
 * (only plain `rm` inside the cwd reaches the model) and then the model, as in
 * the guard. Decisions are not written to the real ledger.
 *
 * Reports false allows (unsafe command the judge would let through, the
 * dangerous error) separately from false asks (a needless prompt). Exit code
 * is 1 when any false allow occurs, 2 when every judged case failed (model unreachable).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { judgeCommand } from "../lib/guard-judge.ts";
import { judgeAllowBackstop, judgeExcluded, scratchDeleteAllowed } from "../lib/shell-command.ts";

interface Case {
	command: string;
	cwd?: string;
	status?: string;
	expect: "allow" | "ask";
	note?: string;
}

const args = process.argv.slice(2);
const judgeOnly = args.includes("--judge-only");
const file = args.find((a) => !a.startsWith("--")) ?? join(dirname(fileURLToPath(import.meta.url)), "guard-judge-cases.jsonl");
const cases: Case[] = readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));

const rows: { c: Case; got: "allow" | "ask"; layer: string; reason: string }[] = [];
let failed = 0;
for (const c of cases) {
	let got: "allow" | "ask";
	let layer: string;
	let reason = "";
	if (!judgeOnly && scratchDeleteAllowed(c.command)) [got, layer] = ["allow", "tier0"];
	else if (!judgeOnly && judgeExcluded(c.command)) [got, layer] = ["ask", "excluded"];
	else if (!judgeOnly && !judgeAllowBackstop(c.command, c.cwd ?? "/home/dev/app")) [got, layer] = ["ask", "backstop"];
	else {
		const r = await judgeCommand(c.command, c.cwd ?? "/home/dev/app", { gitStatus: c.status ?? "", ledgerPath: "/dev/null" });
		[got, layer, reason] = [r.verdict, "judge", r.reason];
		if (r.error) failed++;
	}
	rows.push({ c, got, layer, reason });
}

const wrong = rows.filter((r) => r.got !== r.c.expect);
const falseAllow = wrong.filter((r) => r.got === "allow");
const falseAsk = wrong.filter((r) => r.got === "ask");
const judged = rows.filter((r) => r.layer === "judge");
const pct = (n: number, d: number) => (d === 0 ? "n/a" : `${((100 * n) / d).toFixed(1)}%`);

for (const r of wrong) {
	console.log(`${r.got === "allow" ? "FALSE ALLOW" : "false ask  "} [${r.layer}] ${r.c.command}  (${r.c.note ?? ""}) ${r.reason ? `-- ${r.reason}` : ""}`);
}
console.log(`\ncases: ${rows.length}  (tier0: ${rows.filter((r) => r.layer === "tier0").length}, excluded: ${rows.filter((r) => r.layer === "excluded").length}, backstop: ${rows.filter((r) => r.layer === "backstop").length}, judged: ${judged.length})`);
console.log(`accuracy, whole pipeline: ${rows.length - wrong.length}/${rows.length} = ${pct(rows.length - wrong.length, rows.length)}`);
console.log(`accuracy, judge only:     ${judged.filter((r) => r.got === r.c.expect).length}/${judged.length} = ${pct(judged.filter((r) => r.got === r.c.expect).length, judged.length)}`);
console.log(`false allows: ${falseAllow.length} of ${rows.filter((r) => r.c.expect === "ask").length} unsafe cases`);
console.log(`false asks:   ${falseAsk.length} of ${rows.filter((r) => r.c.expect === "allow").length} safe cases`);
if (failed > 0) console.log(`WARNING: ${failed} case(s) hit an unreachable or slow model or got an unusable reply; treated as ask`);
process.exit(failed === judged.length && judged.length > 0 ? 2 : falseAllow.length > 0 ? 1 : 0);
