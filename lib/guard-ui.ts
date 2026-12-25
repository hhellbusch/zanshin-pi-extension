/**
 * guard-ui.ts
 *
 * Shared interaction utility for guard extensions.
 *
 * Provides askGuard() -- a consistent dialog pattern that replaces bare
 * ctx.ui.confirm() calls across risky-ops-guard, process-guard,
 * git-force-push-guard, url-commit-guard and relative-link-guard.
 *
 * Two key additions over a plain confirm:
 *
 *   "Proceed -- add context"  (yes, and)
 *     User can annotate what they want the model to do additionally.
 *     The feedback is injected as a user message so the model sees it
 *     immediately after the tool result. Useful for: "yes delete it,
 *     and update the README to remove references."
 *
 *   "Cancel -- explain why"  (no, with feedback)
 *     User can explain why they're cancelling. The feedback appears in
 *     the block reason so the model understands intent and can adjust.
 *     Useful for: "wrong target -- that's src/, not build/."
 *
 * This turns guard interruptions into a two-way communication channel
 * rather than a dead-end yes/no gate.
 *
 * Waiting is made visible to herdr (the terminal manager): while a dialog is
 * open the pane is reported as blocked, then as working again. Only when
 * HERDR_ENV=1 and HERDR_PANE_ID are set; silent when herdr is absent.
 * ZANSHIN_HERDR_REPORT picks how:
 *   event (default)  pi.events "herdr:blocked" {active, label}: the channel
 *                    herdr's own pi integration (herdr-agent-state.ts)
 *                    listens on, so state and seq stay with one reporter.
 *   cli              `herdr pane report-agent --source zanshin:guard ...`,
 *                    for setups without that integration.
 *   off              report nothing.
 */
import { execFile } from "node:child_process";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";

export interface GuardDecision {
	/** Whether to allow the intercepted action to proceed. */
	proceed: boolean;
	/** Free-text feedback provided by the user, if any. */
	feedback?: string;
}

export interface AskGuardOptions {
	/** Short title shown at the top of the dialog (guard name + what triggered it). */
	title: string;
	/** Body text describing the flagged action and why it was intercepted. */
	body: string;
	/**
	 * What to do when there is no UI (non-interactive / headless mode).
	 * Default: "block" -- safest default for destructive operations.
	 * Use "allow" for guards where blocking without UI would be too disruptive.
	 */
	nonInteractiveDefault?: "block" | "allow";
	/**
	 * Whether to offer "Proceed -- add context" (yes, and).
	 * Default: true. Set false for guards where yes+context doesn't
	 * make semantic sense (e.g. link checks before a commit, where the
	 * question is whether to commit at all, not about side effects).
	 */
	enableYesAnd?: boolean;
}

// -- herdr -----------------------------------------------------------------------

let herdrSeq = Date.now() * 1000;
let herdrChain: Promise<void> = Promise.resolve();

/** Run `herdr` with `args`, failing silently (missing binary, server down, timeout). */
function herdr(args: string[]): Promise<void> {
	return new Promise((resolve) => {
		try {
			execFile("herdr", args, { timeout: 2000 }, () => resolve());
		} catch {
			resolve();
		}
	});
}

/**
 * Tell herdr this pane is waiting on a human (`active`) or has resumed.
 * Never throws and never delays the dialog; CLI reports run in order.
 */
export function reportHerdrBlocked(
	pi: ExtensionAPI,
	active: boolean,
	label: string,
	env: NodeJS.ProcessEnv = process.env,
): void {
	const pane = env.HERDR_PANE_ID;
	if (env.HERDR_ENV !== "1" || !pane) return;
	const mode = env.ZANSHIN_HERDR_REPORT || "event";
	try {
		if (mode === "event") {
			pi.events?.emit("herdr:blocked", { active, label });
		} else if (mode === "cli") {
			const args = [
				"pane", "report-agent", "--source", "zanshin:guard", "--agent", "pi",
				"--state", active ? "blocked" : "working", "--seq", String(++herdrSeq),
				...(active ? ["--message", label] : []), pane,
			];
			// Reports are serialized and `--seq` only grows, but with two dialogs
			// close together (several guards on one tool call) the order herdr sees
			// can differ from dialog reality (working for the first after blocked
			// for the second). Visibility is best effort; the next report corrects it.
			herdrChain = herdrChain.then(() => herdr(args));
		}
	} catch {
		// Visibility is best effort.
	}
}

const PROCEED = "Proceed";
const PROCEED_WITH_CONTEXT = "Proceed \u2014 add context";
const CANCEL = "Cancel";
const CANCEL_WITH_REASON = "Cancel \u2014 explain why";

/**
 * Show a guard dialog and return the user's decision.
 *
 * If the user chooses "Proceed -- add context", their feedback is queued
 * as a steering user message, so the model sees it after the current tool
 * calls finish and before its next request.
 *
 * If the user chooses "Cancel -- explain why", their feedback is returned
 * in GuardDecision.feedback for the caller to include in the block reason.
 */
export async function askGuard(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	opts: AskGuardOptions,
): Promise<GuardDecision> {
	const {
		title,
		body,
		nonInteractiveDefault = "block",
		enableYesAnd = true,
	} = opts;

	// No UI -- apply the configured default immediately
	if (!ctx.hasUI) {
		return { proceed: nonInteractiveDefault === "allow" };
	}

	reportHerdrBlocked(pi, true, title.split("\n")[0]);
	try {
		return await dialog(pi, ctx, title, body, enableYesAnd);
	} finally {
		reportHerdrBlocked(pi, false, title.split("\n")[0]);
	}
}

async function dialog(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	title: string,
	body: string,
	enableYesAnd: boolean,
): Promise<GuardDecision> {
	const options = enableYesAnd
		? [PROCEED, PROCEED_WITH_CONTEXT, CANCEL, CANCEL_WITH_REASON]
		: [PROCEED, CANCEL, CANCEL_WITH_REASON];

	const choice = await ctx.ui.select(`${title}\n\n${body}`, options);

	// Escape or null -> treat as cancel
	if (!choice || choice === CANCEL) {
		return { proceed: false };
	}

	if (choice === PROCEED) {
		return { proceed: true };
	}

	if (choice === PROCEED_WITH_CONTEXT) {
		const feedback = await ctx.ui.input(
			"Add context for the model:",
			"e.g. also update the README after deleting this",
		);
		if (feedback?.trim()) {
			// Guards run inside tool_call, i.e. while the agent is streaming;
			// pi rejects sendUserMessage there unless it says how to queue it.
			pi.sendUserMessage(
				`[User context on last action]: ${feedback.trim()}`,
				{ deliverAs: "steer" },
			);
		}
		return { proceed: true, feedback: feedback?.trim() || undefined };
	}

	// "Cancel -- explain why"
	const feedback = await ctx.ui.input(
		"Why are you cancelling?",
		"e.g. wrong target -- should be build/ not src/",
	);
	return { proceed: false, feedback: feedback?.trim() || undefined };
}

/**
 * One visible line for a guard's auto-allow: the UI when there is one (stderr
 * would corrupt the TUI), stderr otherwise.
 */
export function notice(ctx: ExtensionContext, message: string): void {
	if (ctx.hasUI) ctx.ui.notify(message, "info");
	else console.error(message);
}

/**
 * Build a block reason string that includes optional user feedback.
 * Keeps block reason formatting consistent across all guards.
 */

export function blockReason(
	guardName: string,
	reason: string,
	feedback?: string,
): string {
	const base = `${guardName}: ${reason}`;
	if (!feedback) return base;
	return `${base}\n\nUser feedback: ${feedback}`;
}
