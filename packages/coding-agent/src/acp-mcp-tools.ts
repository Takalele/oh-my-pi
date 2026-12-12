import { type AgentToolContext, validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import type { AcpToolHost } from "@oh-my-pi/pi-ai/types";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "./session/agent-session";

const tools = [
	{
		name: "mcp_list",
		description:
			"Search active OMP MCP tools by name. Returns exact names, descriptions and input schemas, 10 at a time.",
		inputSchema: {
			type: "object",
			properties: { query: { type: "string" }, offset: { type: "integer", minimum: 0 } },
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
				const { query = "", offset = 0 } = args;
				if (
					typeof query !== "string" ||
					typeof offset !== "number" ||
					!Number.isSafeInteger(offset) ||
					offset < 0
				) {
					return { isError: true, content: [{ type: "text", text: "Invalid search query or offset." }] };
				}
				const filter = query.toLowerCase();
				const matches = names.filter(name => name.toLowerCase().includes(filter));
				const page = matches.slice(offset, offset + 10).flatMap(name => {
					const tool = session.getToolForEvalBridge(name);
					return tool?.name === name
						? [{ name, description: tool.description, inputSchema: toolWireSchema(tool) }]
						: [];
				});
				const nextOffset = offset + 10 < matches.length ? offset + 10 : undefined;
				return { content: [{ type: "text", text: JSON.stringify({ tools: page, nextOffset }) }] };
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
