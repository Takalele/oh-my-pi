import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { ToolCallUpdate } from "@oh-my-pi/pi-utils/acp";
import type { AgentSession } from "./session/agent-session";
import {
	type ApprovalPolicy,
	approvalRestrictions,
	resolveApproval,
	resolveApprovalFromContext,
} from "./tools/approval";
import { approvalTargetKey } from "./tools/approval-targets";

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

// Fetch also covers searches. Only a single URL argument can identify a native URL read.
function fetchPath(request: ToolCallUpdate): string | undefined | false {
	const { rawInput, locations, content } = request;
	if (!isRecord(rawInput)) return undefined;
	const keys = Object.keys(rawInput);
	const key = keys.find(key => key === "Url" || key === "url" || key === "URL");
	if (!key) return undefined;
	if (keys.length !== 1 || locations?.length) return false;
	const path = rawInput[key];
	if (typeof path !== "string" || !/^https?:\/\/[^/]/i.test(path) || /[;\\\s\p{Cc}\p{Cf}]/u.test(path)) {
		return false;
	}
	const url = URL.parse(path);
	if (!url || url.username || url.password) return false;
	if (content?.some(item => item.type !== "content" || item.content.type !== "text" || item.content.text !== path)) {
		return false;
	}
	return path;
}

/** Only structured ACP fields identify an action. Titles are untrusted display text. */
export function nativeApproval(
	request: ToolCallUpdate,
	session: AgentSession,
	context: AgentToolContext,
): ApprovalPolicy {
	const { kind, rawInput } = request;
	const url = kind === "fetch" ? fetchPath(request) : undefined;
	if (url === false) return "deny";
	if (!url && kind !== "read" && kind !== "edit" && kind !== "delete" && kind !== "execute") return "prompt";
	if (rawInput != null && !isRecord(rawInput)) return "deny";
	const raw = rawInput ?? {};
	const command = field(raw.CommandLine, raw.command_line, raw.command);
	const cwd = field(raw.Cwd, raw.cwd, raw.working_directory, raw.workingDirectory);
	const diffs = request.content?.filter(item => item.type === "diff") ?? [];
	const path = field(
		url,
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
	const { approvalMode: mode, userPolicies } = resolveApprovalFromContext(context);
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
	const name = kind === "read" || kind === "fetch" ? "read" : content !== undefined ? "write" : "edit";
	const tool = session.getToolForEvalBridge(name);
	if (tool?.name !== name || !tool.approval || !session.hasBuiltInTool(name)) return "deny";
	const args = { path, content };
	// EditTool inspects OMP patch syntax, not ACP paths. Supply its normal target key directly
	// rather than fabricating a patch. Native agents cannot operate on OMP virtual URLs.
	if (!url && path.includes("://")) return "deny";
	const subject =
		name === "edit"
			? { name, approval: tool.approval, approvalCacheTargets: () => [approvalTargetKey(root, path) ?? path] }
			: tool;
	return resolveApproval(subject, args, mode, userPolicies, undefined, restrictions, context).policy;
}
