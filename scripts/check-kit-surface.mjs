/**
 * check-kit-surface.mjs
 *
 * Deterministic surface audit.
 *
 * Core (Codex / Cursor / any skills host): skill frontmatter, kit links,
 * plugin manifests, README skill index.
 *
 * Pi adapter (subset): registerCommand and the Pi command tables match
 * each other. A skill with no Pi command is legal. push/pop/stack are Pi-only.
 *
 * Not an LLM eval — see kit/evals/README.md.
 *
 * Usage: node scripts/check-kit-surface.mjs
 */

import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = process.env.KIT_SURFACE_ROOT ? resolve(process.env.KIT_SURFACE_ROOT) : resolve(__dirname, "..");

/** Pi runtime only — no SKILL.md */
const PI_ONLY = new Set(["push", "pop", "stack"]);
const PLUGIN_MANIFESTS = [
  "plugin.json",
  ".codex-plugin/plugin.json",
  ".cursor-plugin/plugin.json",
];

const errors = [];

function fail(msg) {
  errors.push(msg);
}

function read(rel) {
  const p = join(root, rel);
  if (!existsSync(p)) {
    fail(`missing file: ${rel}`);
    return "";
  }
  return readFileSync(p, "utf8");
}

function skillDirs() {
  const dir = join(root, "skills");
  return readdirSync(dir)
    .filter((name) => {
      const p = join(dir, name);
      return statSync(p).isDirectory() && existsSync(join(p, "SKILL.md"));
    })
    .sort();
}

function parseFrontmatterName(md, skill) {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) {
    fail(`skills/${skill}/SKILL.md: no YAML frontmatter`);
    return null;
  }
  const name = m[1].match(/^name:\s*(.+)$/m);
  if (!name) {
    fail(`skills/${skill}/SKILL.md: no name: in frontmatter`);
    return null;
  }
  if (!/^description:\s*/m.test(m[1])) {
    fail(`skills/${skill}/SKILL.md: no description: in frontmatter`);
  }
  return name[1].trim();
}

/** Literal pi.registerCommand("x") calls plus `name: "x"` rows of the SKILL_COMMANDS table. */
function registeredCommands(src) {
  const names = [];
  const re = /pi\.registerCommand\(\s*"([a-z0-9-]+)"/g;
  let m;
  while ((m = re.exec(src))) names.push(m[1]);
  const table = src.match(/const SKILL_COMMANDS\b[\s\S]*?\n\];/);
  const rowRe = /\bname:\s*"([a-z0-9-]+)"/g;
  while (table && (m = rowRe.exec(table[0]))) names.push(m[1]);
  return names;
}

function slashList(md) {
  const line = md.split("\n").find((l) => l.includes("| Slash commands |"));
  if (!line) return [];
  const names = [];
  const re = /`\/([a-z][a-z0-9-]*)/g;
  let m;
  while ((m = re.exec(line))) names.push(m[1]);
  return names;
}

function readmeCommandTable(md) {
  const names = [];
  const re = /^\| `\/([a-z][a-z0-9-]*)/gm;
  let m;
  while ((m = re.exec(md))) names.push(m[1]);
  return names;
}

function readmeSkillTable(md) {
  const idx = md.indexOf("## Skills");
  const slice = idx >= 0 ? md.slice(idx, idx + 2500) : md;
  const names = [];
  const re = /^\| `([a-z][a-z0-9-]*)` \|/gm;
  let m;
  while ((m = re.exec(slice))) names.push(m[1]);
  return names;
}

function kitRefsInSkill(md, skill) {
  const re = /(?:`|\()(\.\.\/\.\.\/kit\/[a-zA-Z0-9_./-]+)/g;
  const files = [];
  let m;
  while ((m = re.exec(md))) {
    const rel = m[1];
    if (rel.includes("<")) continue;
    files.push(rel);
  }
  const skillDir = join(root, "skills", skill);
  for (const rel of files) {
    const resolved = resolve(skillDir, rel);
    if (!existsSync(resolved)) {
      fail(`skills/${skill}: broken kit path ${rel}`);
    }
  }
}

function setEq(a, b, labelA, labelB) {
  const A = new Set(a);
  const B = new Set(b);
  for (const x of A) {
    if (!B.has(x)) fail(`${labelA} has "${x}" missing from ${labelB}`);
  }
  for (const x of B) {
    if (!A.has(x)) fail(`${labelB} has "${x}" missing from ${labelA}`);
  }
}

const skills = skillDirs();
const ext = read("extensions/zanshin.ts");
const registered = registeredCommands(ext);
const ws = slashList(read("kit/WORKING-STYLE.md"));
const readmeCmds = readmeCommandTable(read("README.md"));
const readmeSkills = readmeSkillTable(read("README.md"));

if (registered.length === 0) fail("no pi.registerCommand(...) found in extensions/zanshin.ts");

for (const skill of skills) {
  const md = read(`skills/${skill}/SKILL.md`);
  const name = parseFrontmatterName(md, skill);
  if (name && name !== skill) {
    fail(`skills/${skill}: frontmatter name "${name}" != directory`);
  }
  kitRefsInSkill(md, skill);
}

for (const cmd of registered) {
  if (PI_ONLY.has(cmd)) continue;
  if (!skills.includes(cmd)) {
    fail(`registerCommand("${cmd}") has no skills/${cmd}/SKILL.md`);
  }
}

setEq(skills, readmeSkills, "skills/", "README Skills table");

setEq(registered, ws, "Pi registerCommand", "WORKING-STYLE slash-commands row");
setEq(registered, readmeCmds, "Pi registerCommand", "README Pi command table");

for (const f of PLUGIN_MANIFESTS) {
  const raw = read(f);
  if (!raw) continue;
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    fail(`${f}: invalid JSON`);
    continue;
  }
  const skillsField = json.skills;
  if (typeof skillsField !== "string") {
    fail(`${f}: missing skills path`);
    continue;
  }
  const skillsPath = join(root, skillsField.replace(/^\.\//, ""));
  if (!existsSync(skillsPath)) fail(`${f}: skills path does not exist (${skillsField})`);
}

// Claude Code auto-discovers skills/ and hooks/, so its manifest has no skills field.
// Every manifest must still carry the same version, or hosts cache stale copies.
const versioned = [...PLUGIN_MANIFESTS, ".claude-plugin/plugin.json", "package.json"];
const versions = new Map();
for (const f of versioned) {
  try {
    versions.set(f, JSON.parse(read(f) || "{}").version);
  } catch {
    fail(`${f}: invalid JSON`);
  }
}
if (new Set(versions.values()).size > 1) {
  fail(`manifest versions differ: ${[...versions].map(([f, v]) => `${f}=${v}`).join(", ")}`);
}

// Skill descriptions are always-on context in Claude Code and Codex. Hold the line:
// lower these numbers when descriptions get shorter; never raise them without an eval.
const DESC_MAX = 300;
const DESC_TOTAL_MAX = 2600;
let descTotal = 0;
for (const skill of skills) {
  const fm = (read(`skills/${skill}/SKILL.md`).match(/^---\r?\n([\s\S]*?)\r?\n---/) || [])[1] || "";
  const m = fm.match(/^description:\s*(?:>-?\s*\n)?([\s\S]*?)(?=^[\w-]+:|$(?![\s\S]))/m);
  const text = m ? m[1].replace(/\s+/g, " ").trim() : "";
  descTotal += text.length;
  if (text.length > DESC_MAX) fail(`skills/${skill}: description is ${text.length} chars (max ${DESC_MAX})`);
}
if (descTotal > DESC_TOTAL_MAX) fail(`skill descriptions total ${descTotal} chars (max ${DESC_TOTAL_MAX})`);

// Every kit doc must be reachable from somewhere, or it is dead weight.
const reachable = [
  ...skills.map((s) => read(`skills/${s}/SKILL.md`)),
  read("README.md"),
  read("kit/README.md"),
  read("extensions/zanshin.ts"),
].join("\n");
for (const f of readdirSync(join(root, "kit")).filter((f) => f.endsWith(".md") && f !== "README.md")) {
  // Whole-name match: "STYLE.md" must not count as referenced by "WORKING-STYLE.md".
  const named = new RegExp(`(?<![\\w.-])${f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`);
  if (!named.test(reachable)) fail(`kit/${f}: not referenced from skills/, README.md, kit/README.md, or zanshin.ts`);
}

// Every L0 rule names what enforces it, or admits that nothing does (kit/L0-ENFORCERS.md).
const l0Rules = read("kit/L0.md")
  .split("\n")
  .slice(1) // the title line
  .map((l) => l.replace(/^- /, "").trim())
  .filter(Boolean);
const l0Rows = read("kit/L0-ENFORCERS.md")
  .split("\n")
  .filter((l) => l.startsWith("|"))
  .slice(2) // header and divider
  .map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));
for (const rule of l0Rules) {
  const rows = l0Rows.filter(([start]) => start && rule.startsWith(start));
  if (rows.length !== 1) {
    fail(`kit/L0-ENFORCERS.md: ${rows.length || "no"} rows for the L0 rule "${rule.slice(0, 60)}...". Name its guard or eval task, or say "prose only".`);
  }
}
for (const [start, enforcers = ""] of l0Rows) {
  if (!l0Rules.some((rule) => start && rule.startsWith(start))) fail(`kit/L0-ENFORCERS.md: no L0 rule starts with "${start}"`);
  if (enforcers === "prose only") continue;
  for (const item of enforcers.split(",").map((e) => e.trim())) {
    const [, kind, name] = item.match(/^(guard|eval):([a-z0-9-]+)$/) ?? [];
    if (!kind) fail(`kit/L0-ENFORCERS.md: "${item}" is not guard:NAME, eval:NAME or "prose only" ("${start}")`);
    if (kind === "guard" && !existsSync(join(root, "extensions", `${name}.ts`))) fail(`kit/L0-ENFORCERS.md: no extensions/${name}.ts`);
  }
}

const kitIndex = read("kit/README.md");
if (/Plan:\s*Rails/.test(kitIndex)) {
  fail("kit/README.md still calls DESIGN-PHILOSOPHY a plan");
}

const skillsWithoutPi = skills.filter((name) => !registered.includes(name));

console.log("Kit surface");
console.log(`  skills:          ${skills.join(", ")}`);
console.log(`  no Pi command:   ${skillsWithoutPi.join(", ") || "(none)"}`);
console.log(`  Pi commands:     ${registered.join(", ")}`);
console.log(`  descriptions:    ${descTotal} / ${DESC_TOTAL_MAX} chars`);
console.log(`  L0 rules:        ${l0Rules.length}, prose only: ${l0Rows.filter(([, e]) => e === "prose only").length}`);
console.log(`  PI_ONLY:         ${[...PI_ONLY].join(", ")}`);

if (errors.length) {
  console.error(`\n${errors.length} error(s):`);
  for (const e of errors) console.error(`  ❌  ${e}`);
  console.error("\nFix surface drift before pushing.\n");
  process.exit(1);
}

console.log("\n  surface ok\n");
