import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { AcpToolHost } from "@oh-my-pi/pi-ai/types";
import { acpMcpTools } from "./acp-mcp-tools";
import { acpSkillTools } from "./acp-skill-tools";
import type { AgentSession } from "./session/agent-session";

interface HostOptions {
	getSession(): AgentSession;
	getContext(): AgentToolContext;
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
	canPromptUser,
	sanitizeToolText,
}: HostOptions): AcpToolHost {
	const mcp = acpMcpTools(getSession, getContext);
	const skills = acpSkillTools(
		() => getSession().skills,
		() => getSession().hiddenSkillNames,
	);
	return {
		list: () => (getSession().isDisposed ? [] : [...mcp.list(), ...skills.list()]),
		async call(name, args, signal) {
			signal.throwIfAborted();
			if (!getSession().isDisposed) {
				if (skills.list().some(tool => tool.name === name)) return skills.call(name, args, signal);
				if (mcp.list().some(tool => tool.name === name)) return mcp.call(name, args, signal);
			}
			return { isError: true, content: [{ type: "text", text: "ACP tool unavailable in this session." }] };
		},
		async confirm(title, input, signal) {
			if (!canPromptUser || signal.aborted || getSession().isDisposed) return false;
			try {
				const { ui, hasUI } = getContext();
				if (!hasUI || !ui) return false;
				const action = dialogText(sanitizeToolText(title), 160);
				const details = dialogText(sanitizeToolText(JSON.stringify(input ?? null)), 4096);
				const confirmed = await ui.confirm(`Allow ACP action: ${action}?`, details, { signal });
				return confirmed === true && !signal.aborted && !getSession().isDisposed;
			} catch {
				// An unreadable request or a disconnected UI is not consent.
				return false;
			}
		},
	};
}
