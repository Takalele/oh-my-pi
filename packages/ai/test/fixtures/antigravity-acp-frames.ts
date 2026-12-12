#!/usr/bin/env bun
import { createInterface } from "node:readline";

// Replay the prompt's scripted updates over the provider's real JSON-RPC transport.
const sessionId = "frames";
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) continue;
	let result: unknown = {};
	if (method === "initialize") {
		result = { protocolVersion: 1, authMethods: [{ id: "oauth-personal", name: "Google sign-in" }] };
	} else if (method === "session/new") {
		result = { sessionId, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } };
	} else if (method === "session/prompt") {
		for (const frame of JSON.parse(params.prompt.at(-1).text)) {
			const update = { sessionUpdate: "tool_call_update", ...frame };
			process.stdout.write(
				`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } })}\n`,
			);
		}
		result = { stopReason: "end_turn" };
	}
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}
