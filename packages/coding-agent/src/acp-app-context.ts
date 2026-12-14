import * as path from "node:path";
import { redactSensitiveCredentials } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { pathIsWithinLexical } from "@oh-my-pi/pi-utils/dirs";
import { cfgGoalEnabled } from "./goals/settings";
import { loadOverallPlanReference } from "./plan-mode/plan-handoff";
import type { AgentSession } from "./session/agent-session";
import { getContextNotes } from "./session/context-notes";
import { cfgCompactionExperimentalContextManagement } from "./session/context-settings";
import { claimPromptSources } from "./session/context-usage";
import { cfgTodoEnabled } from "./tools/settings";

/** Only live application data, never rendered mode prompts or transcript messages. */
export async function collectAcpAppContext(
	session: AgentSession,
	getContextFiles: (() => readonly { path: string; content: string }[]) | undefined,
	sanitizeToolText: (text: string) => string,
): Promise<{ key: string; text: string }[]> {
	if (session.isDisposed || session.restrictToolNames) return [];
	const { sessionManager, sessionId, settings } = session;
	const reference = session.getApprovedPlanReferencePath();
	const plan = reference?.startsWith("local://")
		? await loadOverallPlanReference(reference, {
				getArtifactsDir: () => sessionManager.getArtifactsDir(),
				getSessionId: () => sessionId,
			}).catch(() => undefined)
		: undefined;
	if (session.isDisposed || session.sessionId !== sessionId) return [];

	const items: { key: string; text: string }[] = [];
	const sanitize = (text: string) => redactSensitiveCredentials(sanitizeToolText(text));
	function add(key: string, value: string | undefined): void {
		if (!value) return;
		const text = sanitize(value);
		if (text.trim()) items.push({ key, text });
	}

	const goal = session.getGoalModeState();
	if (cfgGoalEnabled.get(settings) && goal?.enabled && goal.mode === "active" && goal.goal.status === "active") {
		add("goal", goal.goal.objective);
	}
	if (plan && session.getApprovedPlanReferencePath() === reference) add("plan", plan.content);

	// Source attribution gates visibility; only the original file data crosses the boundary.
	const files = getContextFiles?.();
	if (files?.length) {
		const cwd = path.resolve(sessionManager.getCwd());
		const { byBlock } = claimPromptSources(session.systemPrompt, session.systemPromptSources);
		const visible = new Set<string>();
		for (const sources of byBlock.values()) {
			for (const source of sources) {
				if (source.kind === "instruction-files") visible.add(source.label);
			}
		}
		for (const file of files) {
			if (!visible.delete(file.path) || !pathIsWithinLexical(cwd, path.resolve(cwd, file.path))) continue;
			add(`rules:${sanitize(file.path)}`, file.content);
		}
	}
	if (cfgCompactionExperimentalContextManagement.get(settings)) {
		add("notes", getContextNotes(sessionManager.getModelBranchView())?.text);
	}
	if (cfgTodoEnabled.get(settings) && session.getActiveToolNames().includes("todo")) {
		const lines: string[] = [];
		for (const phase of session.getTodoPhases()) {
			if (!phase.tasks.length) continue;
			lines.push(phase.name);
			for (const task of phase.tasks) lines.push(`[${task.status}] ${task.content}`);
		}
		add("todo", lines.join("\n"));
	}
	return items;
}
