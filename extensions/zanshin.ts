/**
 * Package layout:
 *   kit/        -- Raw markdown depth. Any tool can read these directly.
 *                 WORKING-STYLE.md is the canonical working discipline doc.
 *   extensions/ -- Pi-only. This file adds the L0 compact prompt +
 *                 absolute kit paths to the Pi system prompt as a
 *                 <zanshin> section from before_agent_start. No changes
 *                 needed for Copilot users.
 *   skills/     -- AgentSkills standard (SKILL.md per command). Discovered
 *                 natively by Copilot CLI, Claude Code, and Pi. Add with:
 *                 /skills add <path-to-skills-dir>
 *
 * Distilled Zanshin L0 -- always injected. Full markdown ships in this package
 * under ../kit/ (WORKING-STYLE.md, STYLE.md, STYLE.template.md).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	anyProjectWhatsNext,
	checkpointUserMessage,
	formatResumeGitState,
	hasPlanningScope,
	parseGitResume,
	resolveCheckpointArg,
	resolveShoshinArg,
} from "../lib/planning-project.js";

const extensionDir = dirname(fileURLToPath(import.meta.url));
const kitDir = join(extensionDir, "..", "kit");
const docsDir = join(extensionDir, "..", "docs");
const kitWorking = join(kitDir, "WORKING-STYLE.md");
const kitEngineering = join(kitDir, "ENGINEERING-PRINCIPLES.md");
const kitArtifacts = join(kitDir, "AGILE-ARTIFACT-DISCIPLINE.md");
const kitStyle = join(kitDir, "STYLE.md");
const kitTemplate = join(kitDir, "STYLE.template.md");
const codingConventions = join(docsDir, "CODING-CONVENTIONS.md");

const CHECKPOINT_THRESHOLD = 5;

const skillPath = (name: string): string =>
	join(extensionDir, "..", "skills", name, "SKILL.md");

/**
 * Commands that only hand the model a skill file plus the user's target.
 * The skill is the single source of truth for the procedure; keep prompt
 * text out of here so the two cannot drift. `noTarget` is used verbatim
 * when the command is run without arguments.
 */
const SKILL_COMMANDS: Array<{ name: string; description: string; noTarget: string }> = [
	{
		name: "spar",
		description: "Adversarial review -- steel-man arguments against the current approach",
		noTarget: "Target: the current approach or most recent decision.",
	},
	{
		name: "kaeshi",
		description: "Inversion -- what would guarantee failure?",
		noTarget: "Target: the current goal, plan, or most recent decision.",
	},
	{
		name: "yomi",
		description: "Second-order -- and then what?",
		noTarget: "Target: the action or change under discussion.",
	},
	{
		name: "craft",
		description: "Apply engineering principles (incl. CoC, orchestration vs program)",
		noTarget: "Target: pending git diff, or the code/design under discussion.",
	},
	{
		name: "domain-language",
		description: "Audit domain terms -- evidence only, do not redefine",
		noTarget: "Ask which established term to audit.",
	},
	{
		name: "kihon",
		description: "Basics / fixed forms -- easy pitfalls and quality signals",
		noTarget: "Ask which domain if unclear (shell, secrets, git, k8s, ...). See kit/kihon/README.md.",
	},
	{
		name: "unslop",
		description: "Cut AI tells from a draft",
		noTarget: "Target: the most recent draft in conversation, or ask which file.",
	},
];

function isoUtcNow(): string {
	return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function kitPathBlock(): string {
	if (!existsSync(kitWorking)) {
		return (
			"**Kit files not found** next to this extension (unexpected after `pi install`). " +
			"Ask the user for the path to `WORKING-STYLE.md` if depth is needed."
		);
	}
	return (
		"**Kit (read when task needs full detail -- not every turn):**\n" +
		`- \`${kitWorking}\` -- full working discipline\n` +
		`- \`${kitEngineering}\` -- engineering principles (DRY, KISS, SRP, YAGNI, CoC, orchestration vs program)\n` +
		`- \`${kitArtifacts}\` -- artifact discipline (JBGE, TAGRI, document late)\n` +
		`- \`${kitStyle}\` -- style defaults\n` +
		`- \`${kitTemplate}\` -- blank style template\n` +
		`- \`${join(kitDir, "DESIGN-PHILOSOPHY.md")}\` -- stance map (CoC, omakase, borrowings)\n` +
		`- \`${join(kitDir, "kihon")}/\` -- fixed forms (\`/kihon <domain>\`)\n` +
		`- \`${codingConventions}\` -- extension source file conventions (ASCII-safe, TypeScript style)`
	);
}

/**
 * Minimal L0 -- just failure modes, available commands, and auto-behaviors.
 * Full discipline lives in kit/WORKING-STYLE.md (read on demand).
 */
const ZANSHIN_L0 = `\
## Zanshin

Three failure modes: (1) **Cross-session statelessness** -- commit decisions to files; use the repo as truth. (2) **Context compaction** -- re-read files before depending on their contents. (3) **Fluent-but-wrong** -- challenge significant outputs; do not fabricate.

**Commands:** \`/spar [target]\` .. \`/shoshin\` .. \`/kaeshi [goal]\` .. \`/yomi [action]\` .. \`/craft [target]\` .. \`/domain-language [term]\` .. \`/kihon <domain>\` .. \`/unslop [target]\` .. \`/checkpoint\` .. \`/push <topic>\` .. \`/pop\` .. \`/stack\`

**Auto-behaviors:** Notifies on session start when an existing project is detected (run \`/shoshin\`). Surfaces a checkpoint reminder after ${CHECKPOINT_THRESHOLD} file writes. Stack state persists across sessions.

**Collaboration:** Shorter over longer. Cut before adding. Ask a sharp question when context is incomplete \u2014 don't infer silently. No pleasantries. No filler. **Shoshin posture:** verify framing against source documents; run \`/shoshin\` for deliberate assumption-checking. **Craft posture:** KISS over clever; SRP; DRY on real divergence; prefer one house path over a toggle forest; name glue-vs-program tension in CI/Ansible; on shared defaults/policies name who inherits; run \`/craft\` for deliberate principle review. **Kihon:** fixed forms for easy pitfalls (\`/kihon <domain>\`) \u2014 not craft judgment. **Artifact discipline:** JBGE default; TAGRI before expanding docs; document what proved true.`;

export default function (pi: ExtensionAPI) {
	// Command handlers run even while the agent is streaming. They wait for
	// idle first, but a run can start during a later await; followUp queues
	// the prompt in that case and behaves like a plain send when idle.
	const prompt = (text: string) => pi.sendUserMessage(text, { deliverAs: "followUp" });

	// - State -

	let stack: string[] = [];
	let changesSinceCheckpoint = 0;
	let checkpointNotified = false; // fires once per threshold crossing

	// - Session start: restore state + auto-shoshin notify -

	pi.on("session_start", async (event, ctx) => {
		stack = [];
		changesSinceCheckpoint = 0;
		checkpointNotified = false;

		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "custom") continue;
			if (entry.customType === "zanshin-stack") {
				stack = (entry.data as { stack: string[] }).stack ?? [];
			}
			if (entry.customType === "zanshin-changes") {
				changesSinceCheckpoint = (entry.data as { count: number }).count ?? 0;
			}
			if (entry.customType === "zanshin-checkpoint-notified") {
				checkpointNotified = (entry.data as { notified: boolean }).notified ?? false;
			}
		}

		// Guard status footer -- count *-guard.ts files in extensions/ so the
		// indicator stays accurate as guards are added or removed.
		try {
			const guardCount = readdirSync(extensionDir).filter(
				(f) => f.endsWith("-guard.ts") || f.endsWith("-guard.js"),
			).length;
			const label = ctx.ui.theme.fg("dim", `\u{1f6e1} ${guardCount} guards`);
			ctx.ui.setStatus("zanshin-guards", label);
		} catch {
			// Non-fatal -- skip if directory read fails
		}

		if (event.reason === "startup") {
			if (hasPlanningScope(ctx.cwd)) {
				ctx.ui.notify(
					"Zanshin: existing project detected -- run /shoshin (revalidate handoff before mutating)",
					"info",
				);
			}
		}
	});

	// - System prompt: minimal L0 -

	// A named section, not a returned systemPrompt: pi diffs sections and only
	// patches what changed, so the cached prompt prefix survives across turns.
	pi.on("before_agent_start", async (event) => {
		event.systemPromptOptions.sections.zanshin = `${ZANSHIN_L0}\n\n${kitPathBlock()}`;
	});

	// - Progressive bookkeeping: track file writes -

	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "write" && event.toolName !== "edit") return;
		if (event.isError) return;

		changesSinceCheckpoint++;
		pi.appendEntry("zanshin-changes", { count: changesSinceCheckpoint });

		// Fire once per threshold crossing -- don't spam on every subsequent write.
		if (changesSinceCheckpoint >= CHECKPOINT_THRESHOLD && !checkpointNotified) {
			checkpointNotified = true;
			pi.appendEntry("zanshin-checkpoint-notified", { notified: true });
			ctx.ui.notify(
				"Zanshin: uncommitted changes since last checkpoint -- run /checkpoint",
				"warning",
			);
		}
	});

	// - Session shutdown: warn if work is in flight without a checkpoint -

	pi.on("session_shutdown", async (event, ctx) => {
		if (event.reason !== "quit") return;
		if (changesSinceCheckpoint === 0) return;

		if (!anyProjectWhatsNext(ctx.cwd)) {
			ctx.ui.notify(
				"Zanshin: uncommitted changes with no checkpoint -- run /checkpoint next session",
				"warning",
			);
		}
	});

	// - Skill commands -

	for (const { name, description, noTarget } of SKILL_COMMANDS) {
		pi.registerCommand(name, {
			description,
			handler: async (args, ctx) => {
				const target = args?.trim();
				await ctx.waitForIdle();
				prompt(
					`Apply ${name} (${description}). Read and follow \`${skillPath(name)}\` in full.\n\n` +
						(target ? `Target: ${target}` : noTarget),
				);
			},
		});
	}

	// - /shoshin -

	pi.registerCommand("shoshin", {
		description: "Surface assumptions collaboratively before proceeding",
		handler: async (args, ctx) => {
			const target = args?.trim();
			await ctx.waitForIdle();
			const resolved = resolveShoshinArg(ctx.cwd, target);
			let projectNote: string;
			if (resolved.status === "framing") {
				projectNote =
					`Target: ${target}\n\n` +
					"If this is a pure framing ask, skip resume revalidation. " +
					"If the session may mutate, name the project (`/shoshin <project>`) before treating a handoff as current.";
			} else if (resolved.status === "ambiguous") {
				projectNote =
					`No project argument. Briefs exist for: ${resolved.projects.join(", ")}. ` +
					"Do not revalidate a handoff. Do not prefer the newest BRIEF.md. " +
					"Ask which project before declaring any handoff current.";
			} else if (resolved.status === "missing") {
				projectNote = `Project "${resolved.name}" is not a directory under .planning/. Ask for a project name.`;
			} else {
				projectNote =
					`Project: ${resolved.name}. Revalidate \`${join(resolved.dir, "whats-next.md")}\` before mutating. ` +
					"A named project stays selected when another brief is newer.";
			}
			prompt(`Apply shoshin. Read and follow \`${skillPath("shoshin")}\` in full.\n\n${projectNote}`);
		},
	});

	// - /checkpoint -

	pi.registerCommand("checkpoint", {
		description: "Write a Zanshin checkpoint to project-scoped whats-next.md",
		handler: async (args, ctx) => {
			await ctx.waitForIdle();

			const resolved = resolveCheckpointArg(ctx.cwd, args?.trim());
			if (resolved.status === "framing") {
				prompt("Name a project: `/checkpoint <project>`. Do not write a handoff from a prose target.");
				return;
			}
			if (resolved.status === "ambiguous") {
				prompt(
					`More than one project has a BRIEF.md (${resolved.projects.join(", ")}). ` +
						"Pass `/checkpoint <project>`. Do not write a handoff, and do not pick the newest brief.",
				);
				return;
			}
			if (resolved.status === "missing") {
				prompt(`No .planning/${resolved.name}/. Name a project directory under .planning/.`);
				return;
			}

			const cpFile = join(resolved.dir, "whats-next.md");
			let branch = "unknown";
			let hash = "unknown";
			let subject = "no git repo";
			try {
				const { stdout } = await pi.exec(
					"bash",
					[
						"-c",
						"printf '%s\\0%s\\0%s' \"$(git branch --show-current)\" \"$(git rev-parse --short HEAD)\" \"$(git log -1 --format=%s)\"",
					],
					{ cwd: ctx.cwd },
				);
				const parsed = parseGitResume(stdout);
				branch = parsed.branch;
				hash = parsed.hash;
				subject = parsed.subject;
			} catch {
				subject = "no git repo";
			}
			const gitState = formatResumeGitState(branch, hash, isoUtcNow());

			const stackState =
				stack.length > 0
					? stack
							.map((t, i) =>
								i === stack.length - 1
									? `  - [open] ${t}`
									: `  - [bottom] ${t}`,
							)
							.join("\n")
					: "none";

			changesSinceCheckpoint = 0;
			checkpointNotified = false;
			pi.appendEntry("zanshin-changes", { count: 0 });

			prompt(
				checkpointUserMessage({
					cpFile,
					projectName: resolved.name,
					gitState,
					commitSubject: subject,
					stackState,
					skillPath: skillPath("checkpoint"),
				}),
			);
		},
	});

	// - /push -

	pi.registerCommand("push", {
		description: "Push a topic onto the Zanshin stack",
		handler: async (args, ctx) => {
			const topic = args?.trim();
			if (!topic) {
				ctx.ui.notify("Usage: /push <topic name>", "warning");
				return;
			}
			stack.push(topic);
			pi.appendEntry("zanshin-stack", { stack: [...stack] });
			ctx.ui.notify(
				` v pushed "${topic}" (stack depth ${stack.length})`,
				"info",
			);
		},
	});

	// - /pop -

	pi.registerCommand("pop", {
		description: "Pop current topic and return to parent",
		handler: async (args, ctx) => {
			if (stack.length === 0) {
				ctx.ui.notify("Stack is empty", "warning");
				return;
			}
			const popped = stack.pop()!;
			pi.appendEntry("zanshin-stack", { stack: [...stack] });
			const parent = stack[stack.length - 1] ?? "root";
			ctx.ui.notify(` ^ resolved "${popped}" -- back to "${parent}"`, "info");
		},
	});

	// - /stack -

	pi.registerCommand("stack", {
		description: "Show the current Zanshin stack",
		handler: async (args, ctx) => {
			if (stack.length === 0) {
				ctx.ui.notify("Stack is empty", "info");
				return;
			}
			const lines = stack
				.map((t, i) => {
					const marker = i === stack.length - 1 ? "->" : " ";
					return `${marker} ${i + 1}. ${t}`;
				})
				.join("\n");
			ctx.ui.notify(`Stack (depth ${stack.length}):\n${lines}`, "info");
		},
	});
}
