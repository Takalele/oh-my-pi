import { type AgentToolContext, validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import type { AcpToolHost } from "@oh-my-pi/pi-ai/types";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "./session/agent-session";

const tools = [
	{
		name: "mcp_list",
		description:
			"Search only when an MCP tool is needed. Use server and/or action keywords, e.g. 'codebase memory index repository'. Reuse known names instead of listing again.",
		inputSchema: {
			type: "object",
			properties: { query: { type: "string", minLength: 1 } },
			required: ["query"],
			additionalProperties: false,
		},
	},
	{
		name: "mcp_call",
		description: "Call an active MCP tool by exact name from mcp_list with its JSON arguments object.",
		inputSchema: {
			type: "object",
			properties: { name: { type: "string" }, arguments: { type: "object", additionalProperties: true } },
			required: ["name"],
			additionalProperties: false,
		},
	},
];

export function acpMcpTools(
	getSession: () => Pick<AgentSession, "getSelectedMCPToolNames" | "getToolForEvalBridge">,
	getContext: () => AgentToolContext,
): Pick<AcpToolHost, "list" | "call"> {
	return {
		list: () => (getSession().getSelectedMCPToolNames().length ? tools : []),
		async call(method, args, signal) {
			signal.throwIfAborted();
			const session = getSession();
			const names = session.getSelectedMCPToolNames();
			if (method === "mcp_list") {
				const { query } = args;
				const terms = typeof query === "string" ? query.toLowerCase().match(/[\p{L}\p{N}]+/gu) : undefined;
				if (!terms?.length || terms.every(term => term === "mcp")) {
					return { isError: true, content: [{ type: "text", text: "Specify a server or action keyword." }] };
				}
				const matches = names.filter(name => {
					const key = name.toLowerCase();
					return terms.every(term => key.includes(term));
				});
				if (matches.length > 10) {
					const text = JSON.stringify({
						matches: matches.length,
						names: matches.slice(0, 30),
						hint: "Narrow the query to get input schemas.",
					});
					return { content: [{ type: "text", text }] };
				}
				const page = matches.flatMap(name => {
					const tool = session.getToolForEvalBridge(name);
					return tool?.name === name
						? [{ name, description: tool.description, inputSchema: toolWireSchema(tool) }]
						: [];
				});
				return { content: [{ type: "text", text: JSON.stringify({ tools: page }) }] };
			}
			// Use the live, permission-wrapped tool, never a cached server handle or an alias.
			const { name, arguments: input = {} } = args;
			const tool =
				method === "mcp_call" && typeof name === "string" && names.includes(name)
					? session.getToolForEvalBridge(name)
					: undefined;
			if (!tool || tool.name !== name || !isRecord(input)) {
				return { isError: true, content: [{ type: "text", text: "Unknown MCP tool or invalid arguments." }] };
			}
			const id = crypto.randomUUID();
			const validated = validateAgentToolArguments(
				tool,
				{ type: "toolCall", id, name, arguments: input },
				"payload",
			);
			const result = await tool.execute(id, validated, signal, undefined, getContext());
			const content = result.content.filter(block => block.type === "text" || block.type === "image");
			return { content, isError: result.isError };
		},
	};
}
