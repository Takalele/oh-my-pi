import { isRecord, untilAborted, VERSION } from "@oh-my-pi/pi-utils";
import type { McpServer } from "@oh-my-pi/pi-utils/acp";
import type { AcpToolHost } from "../types";

export interface AcpMcpBridge {
	server: McpServer;
	close(): void;
}

type RequestId = string | number;

function isRequestId(value: unknown): value is RequestId {
	return typeof value === "string" || Number.isSafeInteger(value);
}

function failure(id: RequestId | null, code: number, message: string): Response {
	return Response.json({ jsonrpc: "2.0", id, error: { code, message } });
}

/** One loopback endpoint per ACP session. Discovery can precede the first prompt. */
export function startAcpMcpBridge(
	getHost: () => AcpToolHost | undefined,
	getSignal: () => AbortSignal | undefined,
): AcpMcpBridge {
	const authorization = `Bearer ${crypto.randomUUID()}`;
	const shutdown = new AbortController();
	const pending = new Map<RequestId, { turn: AbortSignal; cancel: AbortController }>();
	const listener = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		development: false,
		async fetch(request, server) {
			if (request.headers.get("authorization") !== authorization) return new Response(null, { status: 401 });
			if (request.headers.has("origin")) return new Response(null, { status: 403 });
			if (new URL(request.url).pathname !== "/mcp") return new Response(null, { status: 404 });
			if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });

			// A delayed POST must never borrow a later prompt's authority.
			const turn = getSignal();
			let body: unknown;
			try {
				body = await request.json();
			} catch {
				return failure(null, -32700, "Parse error");
			}
			if (!isRecord(body) || body.jsonrpc !== "2.0" || "result" in body || "error" in body) {
				return failure(null, -32600, "Invalid request");
			}
			const { id, method, params = {} } = body;
			if (typeof method !== "string" || !method || (id !== undefined && !isRequestId(id))) {
				return failure(null, -32600, "Invalid request");
			}
			if (id === undefined) {
				if (method === "notifications/cancelled" && isRecord(params) && isRequestId(params.requestId)) {
					const call = pending.get(params.requestId);
					if (call && call.turn === turn) call.cancel.abort();
				}
				// Notifications (including initialized) never invoke a tool or receive an RPC reply.
				return new Response(null, { status: 202 });
			}
			if (!isRecord(params)) return failure(id, -32602, "Invalid params");
			const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
			switch (method) {
				case "initialize": {
					const version = params.protocolVersion;
					return reply({
						protocolVersion: version === "2025-03-26" || version === "2025-06-18" ? version : "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "omp", version: VERSION },
					});
				}
				case "tools/list": {
					const tools = getHost()?.list() ?? [];
					return reply({
						tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
					});
				}
				case "tools/call":
					break;
				default:
					return failure(id, -32601, "Method not found");
			}

			const { name, arguments: args = {} } = params;
			if (typeof name !== "string" || !name.trim() || !isRecord(args)) return failure(id, -32602, "Invalid params");
			const host = getHost();
			if (!host || !turn || turn.aborted || turn !== getSignal()) return failure(id, -32000, "No active turn");
			if (pending.has(id)) return failure(id, -32600, "Duplicate request ID");
			if (!host.list().some(tool => tool.name === name)) return failure(id, -32602, "Unknown tool");

			server.timeout(request, 0);
			const cancel = new AbortController();
			const signal = AbortSignal.any([turn, cancel.signal, request.signal, shutdown.signal]);
			pending.set(id, { turn, cancel });
			try {
				const { content, isError } = await untilAborted(signal, () => host.call(name, args, signal));
				if (signal.aborted || turn !== getSignal()) return failure(id, -32800, "Request cancelled");
				return reply({
					content: content.map(block =>
						block.type === "image"
							? { type: "image", data: block.data, mimeType: block.mimeType }
							: { type: "text", text: block.text },
					),
					isError,
				});
			} catch {
				if (signal.aborted) return failure(id, -32800, "Request cancelled");
				return reply({ isError: true, content: [{ type: "text", text: "Tool execution failed" }] });
			} finally {
				pending.delete(id);
			}
		},
		error() {
			return failure(null, -32603, "Internal error");
		},
	});
	return {
		server: {
			type: "http",
			name: "omp",
			url: `http://127.0.0.1:${listener.port}/mcp`,
			headers: [{ name: "Authorization", value: authorization }],
		},
		close() {
			if (shutdown.signal.aborted) return;
			shutdown.abort();
			void listener.stop(true);
		},
	};
}
