import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { AcpToolHost } from "@oh-my-pi/pi-ai/types";
import { isRecord } from "@oh-my-pi/pi-utils";
import { collectAcpAppContext } from "./acp-app-context";
import { acpMcpTools } from "./acp-mcp-tools";
import { nativeApproval } from "./acp-native-approval";
import { acpSkillTools } from "./acp-skill-tools";
import type { AgentSession } from "./session/agent-session";
import { approvalRestrictions, resolveApproval, resolveApprovalFromContext } from "./tools/approval";

interface HostOptions {
	getSession(): AgentSession;
	getContext(): AgentToolContext;
	getContextFiles?(): readonly { path: string; content: string }[];
	canPromptUser: boolean;
	sanitizeToolText(text: string): string;
}

function dialogText(text: string, limit: number): string {
	// Keep untrusted terminal controls, line separators and bidi overrides out of the dialog.
	const clean = Bun.stripANSI(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
	return clean.length > limit ? `${clean.slice(0, limit - 3)}...` : clean;
}

export function createAcpToolHost({
	getSession,
	getContext,
	getContextFiles,
	canPromptUser,
	sanitizeToolText,
}: HostOptions): AcpToolHost {
	const mcp = acpMcpTools(getSession, getContext);
	const skills = acpSkillTools(
		() => getSession().skills,
		() => getSession().hiddenSkillNames,
	);
	async function ask(context: AgentToolContext, title: string, input: unknown, signal: AbortSignal): Promise<boolean> {
		const { ui, hasUI } = context;
		if (!canPromptUser || !hasUI || !ui) return false;
		const action = dialogText(sanitizeToolText(title), 160);
		const details = dialogText(sanitizeToolText(JSON.stringify(input ?? null)), 4096);
		const confirmed = await ui.confirm(`Allow ACP action: ${action}?`, details, { signal });
		return confirmed === true && !signal.aborted && !getSession().isDisposed;
	}
	return {
		appContext: () => collectAcpAppContext(getSession(), getContextFiles, sanitizeToolText),
		list: () => (getSession().isDisposed ? [] : [...mcp.list(), ...skills.list()]),
		async call(name, args, signal) {
			signal.throwIfAborted();
			if (!getSession().isDisposed) {
				if (skills.list().some(tool => tool.name === name)) return skills.call(name, args, signal);
				if (mcp.list().some(tool => tool.name === name)) return mcp.call(name, args, signal);
			}
			return { isError: true, content: [{ type: "text", text: "ACP tool unavailable in this session." }] };
		},
		async confirmNative(request, signal) {
			if (signal.aborted || getSession().isDisposed) return false;
			try {
				const context = getContext();
				const policy = nativeApproval(request, getSession(), context);
				if (policy === "deny") return false;
				const metadata = context.toolCall?.providerMetadata;
				const checks = metadata?.type === "computer" ? metadata.pendingSafetyChecks : [];
				if (policy === "allow" && checks.length === 0) return true;
				const title = `${request.kind ?? "unknown"}: ${request.title ?? request.toolCallId}`;
				return await ask(context, title, checks.length ? { checks, request } : request, signal);
			} catch {
				return false;
			}
		},
		async confirm(title, input, signal) {
			if (signal.aborted || getSession().isDisposed) return false;
			try {
				const context = getContext();
				const metadata = context.toolCall?.providerMetadata;
				const safetyCheck = metadata?.type === "computer" && metadata.pendingSafetyChecks.length > 0;
				const { approvalMode, userPolicies } = resolveApprovalFromContext(context);
				const restrictions = approvalRestrictions(context.settings, getSession().sessionManager.getCwd());
				if (title === "omp_mcp_call") {
					if (!isRecord(input) || typeof input.name !== "string") return false;
					const session = getSession();
					if (!session.getSelectedMCPToolNames().includes(input.name)) return false;
					const tool = session.getToolForEvalBridge(input.name);
					if (!tool || tool.name !== input.name) return false;
					const decision = resolveApproval(
						tool,
						input.arguments ?? {},
						approvalMode,
						userPolicies,
						undefined,
						restrictions,
						context,
					);
					if (decision.policy === "deny") return false;
					// The wrapped MCP tool owns prompts, hooks and final approval on the validated arguments.
					if (!safetyCheck) return true;
				} else if (title === "omp_mcp_list" || title === "omp_skills_list" || title === "omp_skills_read") {
					const decision = resolveApproval(
						{ name: title, approval: () => ({ tier: "read" }) },
						input,
						approvalMode,
						userPolicies,
						undefined,
						restrictions,
						context,
					);
					if (decision.policy === "deny") return false;
					if (decision.policy === "allow" && !safetyCheck) return true;
				}
				return await ask(context, title, input, signal);
			} catch {
				// An unreadable request or a disconnected UI is not consent.
				return false;
			}
		},
	};
}
