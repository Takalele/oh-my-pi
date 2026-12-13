import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { ToolCallUpdate } from "@oh-my-pi/pi-utils/acp";
import type { AgentSession } from "./session/agent-session";
import { type ApprovalPolicy, approvalRestrictions, resolveApproval, resolveApprovalFromContext } from "./tools/approval";
import { approvalTargetKey } from "./tools/approval-targets";
import { cfgToolsApprovalMode } from "./tools/settings";

// A conflicting alias or second target cannot be authorized by checking only the first.
function field(...values: unknown[]): string | undefined | false {
	let result: string | undefined;
	for (const value of values) {
		if (value === undefined) continue;
		if (typeof value !== "string" || !value.trim() || value.includes("\0")) return false;
		if (result !== undefined && result !== value) return false;
		result = value;
	}
	return result;
}

/** Only structured ACP fields identify an action. Titles are untrusted display text. */
export function nativeApproval(request: ToolCallUpdate, session: AgentSession, context: AgentToolContext): ApprovalPolicy {
	const { kind, rawInput } = request;
	if (kind !== "read" && kind !== "edit" && kind !== "delete" && kind !== "execute") return "prompt";
	if (rawInput != null && !isRecord(rawInput)) return "deny";
	const raw = rawInput ?? {};
	const command = field(raw.CommandLine, raw.command_line, raw.command);
	const cwd = field(raw.Cwd, raw.cwd, raw.working_directory, raw.workingDirectory);
	const diffs = request.content?.filter(item => item.type === "diff") ?? [];
	const path = field(
		raw.TargetFile,
		raw.AbsolutePath,
		raw.file_path,
		raw.filePath,
		raw.path,
		...(request.locations ?? []).map(location => location.path),
		...diffs.map(diff => diff.path),
	);
	const content = raw.CodeContent ?? raw.content;
	const replacement = raw.ReplacementContent;
	if (kind !== "edit" && (content !== undefined || replacement !== undefined || diffs.length)) return "deny";
	const { approvalMode, userPolicies } = resolveApprovalFromContext(context);
	// The schema default grants local tools execution, not another agent's native operations.
	const mode =
		approvalMode === "yolo" && !context.autoApprove && !context.settings?.isConfigured(cfgToolsApprovalMode)
			? "always-ask"
			: approvalMode;
	const root = session.sessionManager.getCwd();
	const restrictions = approvalRestrictions(context.settings, root);
	if (kind === "execute") {
		if (!command || cwd === false || path !== undefined) return "deny";
		const tool = session.getToolForEvalBridge("bash");
		if (tool?.name !== "bash" || !tool.approval || !session.hasBuiltInTool("bash")) return "deny";
		const decision = resolveApproval(tool, { command, cwd }, mode, userPolicies, undefined, restrictions, context);
		// A mounted OMP tool command would pass its own gate locally. Native shells don't run that gate.
		if (decision.policy === "allow" && decision.tier === "read" && mode !== "yolo") return "prompt";
		return decision.policy;
	}
	if (!path || command !== undefined || cwd !== undefined || request.content?.some(item => item.type === "terminal")) {
		return "deny";
	}
	if (content !== undefined && (typeof content !== "string" || replacement !== undefined)) return "deny";
	// ACP has one edit kind. Full-file writes use write; replacements and deletions use edit.
	const name = kind === "read" ? "read" : content !== undefined ? "write" : "edit";
	const tool = session.getToolForEvalBridge(name);
	if (tool?.name !== name || !tool.approval || !session.hasBuiltInTool(name)) return "deny";
	const args = { path, content };
	// EditTool inspects OMP patch syntax, not ACP paths. Supply its normal target key directly
	// rather than fabricating a patch. Native agents cannot operate on OMP virtual URLs.
	if (path.includes("://")) return "deny";
	const subject = name === "edit" ? { name, approval: tool.approval, approvalCacheTargets: () => [approvalTargetKey(root, path) ?? path] } : tool;
	return resolveApproval(subject, args, mode, userPolicies, undefined, restrictions, context).policy;
}
