#!/usr/bin/env bun
import * as readline from "node:readline";

const sessionId = "quota-session";
const reset = process.env.ANTIGRAVITY_FAKE_MODE;
const quota = `Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in ${reset}.`;
const send = (frame: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);

// A fresh process always hits quota. Only a replay on this session can succeed.
let original: string | undefined;
let limitedAt = 0;
for await (const line of readline.createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line) as {
		id?: number | string;
		method: string;
		params: { prompt: { type: string; text?: string }[] };
	};
	if (id === undefined) continue;
	switch (method) {
		case "initialize":
			send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
			break;
		case "authenticate":
			send({ id, result: {} });
			break;
		case "session/new":
			send({
				id,
				result: {
					sessionId,
					modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
				},
			});
			break;
		case "session/prompt": {
			const prompt = params.prompt
				.filter(block => block.type === "text")
				.map(block => block.text)
				.join("\n");
			let text = quota;
			if (original === undefined) {
				original = prompt;
				limitedAt = Date.now();
			} else if (reset === "1 second" && Date.now() - limitedAt >= 1_000 && prompt === original) {
				text = `Recovered: ${prompt}`;
			}
			send({
				method: "session/update",
				params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
			});
			send({ id, result: { stopReason: "end_turn" } });
			break;
		}
		default:
			send({ id, error: { code: -32601, message: `Unexpected method: ${method}` } });
	}
}
