#!/usr/bin/env bun
/**
 * Stdio JSON-RPC stand-in for the official `agy_acp_server` binary, driven by
 * antigravity-acp provider tests through OMP_ANTIGRAVITY_ACP_PATH. Modes via
 * ANTIGRAVITY_FAKE_MODE:
 *   signed-out — print the sign-in prompt line, then fail authenticate
 *   cancel     — hold the prompt until session/cancel, then answer cancelled
 *   (default)  — full happy turn with thought/text/tool updates + usage
 */
import * as readline from "node:readline";

const AUTH_URL =
	"https://accounts.google.com/o/oauth2/v2/auth?client_id=fake&redirect_uri=http%3A%2F%2F127.0.0.1%3A8123%2Fcallback&response_type=code";
const mode = process.env.ANTIGRAVITY_FAKE_MODE ?? "happy";
// Runtime 1.4 lists family BASE ids; some builds list tiered SKUs. Tests pick
// the shape via ANTIGRAVITY_FAKE_CHOICE_STYLE.
const choiceStyle = process.env.ANTIGRAVITY_FAKE_CHOICE_STYLE ?? "sku";

const out = (msg: Record<string, unknown>) => {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
};
const respond = (id: number | string, result: unknown) => out({ jsonrpc: "2.0", id, result });
const fail = (id: number | string, code: number, message: string) =>
	out({ jsonrpc: "2.0", id, error: { code, message } });
const notify = (method: string, params: unknown) => out({ jsonrpc: "2.0", method, params });

const configOptions = (currentModel: string, currentLevel: string) => [
	{
		id: "model",
		name: "Model",
		type: "select",
		currentValue: currentModel,
		options:
			choiceStyle === "base"
				? [
						{ value: "gemini-3.7-flash", name: "Gemini 3.7 Flash" },
						{ value: "gemini-pro-agent", name: "Gemini 3.1 Pro (High)" },
					]
				: [
						{ value: "gemini-3.7-flash-high", name: "Gemini 3.7 Flash (High)" },
						{ value: "gemini-3.7-flash-medium", name: "Gemini 3.7 Flash (Medium)" },
						{ value: "gemini-3.7-flash-low", name: "Gemini 3.7 Flash (Low)" },
						{ value: "gemini-pro-agent", name: "Gemini 3.1 Pro (High)" },
					],
	},
	{
		id: "thinking_level",
		name: "Thinking Level",
		category: "thought_level",
		type: "select",
		currentValue: currentLevel,
		options: [
			{ value: "low", name: "Low" },
			{ value: "high", name: "High" },
		],
	},
];

let currentModel = "gemini-3.7-flash-high";
let currentLevel = "high";
let currentModeId = mode === "mode-error" ? "yolo" : "default";
let promptCount = 0;
let pendingId: number | string | undefined;
let bridge: { url: string; headers: { name: string; value: string }[] } | undefined;

async function main(): Promise<void> {
	const rl = readline.createInterface({ input: process.stdin });
	for await (const line of rl) {
		if (!line.trimStart().startsWith("{")) continue;
		const msg = JSON.parse(line) as {
			id?: number | string;
			method?: string;
			params?: Record<string, unknown>;
			result?: { outcome?: { outcome: string; optionId?: string } };
		};
		if (msg.id === "exit-barrier") process.exit(1);
		if (msg.id === "approval" && pendingId !== undefined) {
			const answer = msg.result?.outcome;
			if (mode === "bridge" && bridge) {
				if (answer?.optionId === "allow") {
					const headers = new Headers({
						"Content-Type": "application/json",
						Accept: "application/json, text/event-stream",
					});
					for (const header of bridge.headers) headers.set(header.name, header.value);
					const response = await fetch(bridge.url, {
						method: "POST",
						headers,
						body: JSON.stringify({
							jsonrpc: "2.0",
							id: 1,
							method: "tools/call",
							params: { name: "skills_read", arguments: { name: "demo" } },
						}),
					});
					const body = await response.text();
					notify("session/update", {
						sessionId: "sess-fake-1",
						update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: body } },
					});
				}
				respond(pendingId, { stopReason: "end_turn" });
				pendingId = undefined;
				continue;
			}
			if (mode === "native") {
				notify("session/update", {
					sessionId: "sess-fake-1",
					update: {
						sessionUpdate: "agent_message_chunk",
						content: {
							type: "text",
							text: `decision=${answer?.optionId ?? answer?.outcome};turn=${promptCount}`,
						},
					},
				});
				respond(pendingId, { stopReason: "end_turn" });
				pendingId = undefined;
				continue;
			}
			const denied = mode === "permission" ? answer?.optionId === "deny" : answer?.outcome === "cancelled";
			if (denied) respond(pendingId, { stopReason: "end_turn" });
			else fail(pendingId, -32000, "Unexpected permission response");
			pendingId = undefined;
			continue;
		}
		if (!msg.method) continue;
		if (msg.method === "session/cancel") {
			if (mode === "abort-exit") process.exit(1);
			if (pendingId !== undefined) respond(pendingId, { stopReason: "cancelled" });
			pendingId = undefined;
			continue;
		}
		if (msg.id === undefined) continue;
		const { id, method, params = {} } = msg;
		switch (method) {
			case "initialize":
				respond(id, {
					protocolVersion: 1,
					agentInfo: { name: "fake-agy", version: "1.4.5" },
					agentCapabilities: { mcpCapabilities: { http: mode === "bridge" } },
					authMethods:
						mode === "other-auth"
							? [{ id: "vertex", name: "Vertex" }]
							: [{ id: "oauth-personal", name: "Google sign-in" }],
				});
				break;
			case "authenticate":
				if (params.methodId !== "oauth-personal") {
					fail(id, -32000, "Unexpected auth method");
				} else if (mode === "signed-out") {
					process.stdout.write(`Open the following link to authenticate the ACP server: ${AUTH_URL}\n`);
					fail(id, -32000, "Authentication required");
				} else {
					respond(id, {});
				}
				break;
			case "session/new":
				if (mode === "bridge" && Array.isArray(params.mcpServers)) bridge = params.mcpServers[0];
				if (mode === "no-http" && Array.isArray(params.mcpServers) && params.mcpServers.length) {
					fail(id, -32602, "Unsupported transport");
					break;
				}
				if (mode.startsWith("compact")) {
					notify("session/update", {
						sessionId: "sess-fake-1",
						update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] },
					});
				}
				respond(id, {
					sessionId: "sess-fake-1",
					modes:
						mode === "no-modes"
							? undefined
							: {
									currentModeId,
									availableModes: [
										{ id: "default", name: "Default" },
										{ id: "auto_edit", name: "Auto accept edits" },
										{ id: "yolo", name: "YOLO" },
									],
								},
					configOptions: mode === "no-config" ? [] : configOptions(currentModel, currentLevel),
				});
				break;
			case "session/set_config_option": {
				const configId = String(params.configId ?? "");
				const value = String(params.value ?? "");
				if (configId === "model") currentModel = value;
				if (configId === "thinking_level") currentLevel = value;
				if (mode.startsWith("compact")) {
					// No active turn during configuration.
					notify("session/update", {
						sessionId: params.sessionId,
						update: { sessionUpdate: "usage_update", used: 700, size: 1000 },
					});
				}
				respond(id, { configOptions: configOptions(currentModel, currentLevel) });
				break;
			}
			case "session/set_mode":
				if (mode === "mode-error") {
					fail(id, -32000, "Cannot change mode");
					break;
				}
				currentModeId = String(params.modeId);
				respond(id, {});
				break;
			case "session/request_permission":
				// Should never arrive: the provider is the client here.
				fail(id, -32601, "fake agent does not request permission");
				break;
			case "session/prompt": {
				const sessionId = String(params.sessionId ?? "");
				promptCount++;
				if (mode.startsWith("quota")) {
					if (mode === "quota-work")
						notify("session/update", {
							sessionId,
							update: {
								sessionUpdate: "tool_call",
								toolCallId: "work",
								kind: "edit",
								title: "Edit",
								status: "completed",
							},
						});
					for (const text of [
						"Usage Lim",
						"it Reached\n\nYou have reached your current quota for this period. Your limit will reset in 3 days, 3 hours.",
						...(mode === "quota-example" ? [" A quoted example."] : []),
					]) {
						notify("session/update", {
							sessionId,
							update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
						});
					}
					respond(id, { stopReason: "end_turn" });
					break;
				}
				if (mode.startsWith("compact")) {
					if (promptCount === 1) {
						for (const [used, size] of [
							[-1, 1000],
							[1.5, 1000],
							[0, 0],
							[101, 100],
							["5", 10],
						]) {
							notify("session/update", { sessionId, update: { sessionUpdate: "usage_update", used, size } });
						}
						notify("session/update", {
							sessionId: "foreign",
							update: { sessionUpdate: "usage_update", used: 2, size: 3 },
						});
						notify("session/update", {
							sessionId: "foreign",
							update: { sessionUpdate: "available_commands_update", availableCommands: [] },
						});
						respond(id, { stopReason: "end_turn" });
						break;
					}
					const blocks = params.prompt;
					if (Array.isArray(blocks) && blocks[0]?.text === "/compact") {
						if (
							blocks.length !== 1 ||
							blocks[0].type !== "text" ||
							currentModeId !== "default" ||
							sessionId !== "sess-fake-1"
						) {
							fail(id, -32602, "Unexpected compact dispatch");
							break;
						}
						if (mode === "compact-cancel") {
							pendingId = id;
							break;
						}
						if (mode === "compact-no-update") {
							respond(id, {
								stopReason: "end_turn",
								usage: { inputTokens: 7, outputTokens: 1, totalTokens: 8 },
							});
							break;
						}
						notify("session/update", {
							sessionId,
							update: { sessionUpdate: "usage_update", used: 0, size: 900 },
						});
						notify("session/update", {
							sessionId,
							update: {
								sessionUpdate: "available_commands_update",
								availableCommands: [{ name: "compact-all" }],
							},
						});
						pendingId = id;
						out({
							jsonrpc: "2.0",
							id: "approval",
							method: "session/request_permission",
							params: {
								sessionId,
								toolCall: { toolCallId: "compact-edit", title: "Edit?", kind: "edit" },
								options: [{ kind: "allow_once", optionId: "allow", name: "Allow" }],
							},
						});
						break;
					}
				}
				if (mode === "bridge") {
					if (!bridge) {
						fail(id, -32602, "Missing MCP server");
						break;
					}
					pendingId = id;
					out({
						jsonrpc: "2.0",
						id: "approval",
						method: "session/request_permission",
						params: {
							sessionId,
							toolCall: {
								toolCallId: "skill",
								title: "omp_skills_read",
								rawInput: { arguments: { name: "demo" }, name: "demo" },
							},
							options: [
								{ kind: "allow_once", optionId: "allow", name: "Allow" },
								{ kind: "reject_once", optionId: "deny", name: "Reject" },
							],
						},
					});
					break;
				}
				if (mode === "native") {
					pendingId = id;
					const options = [
						{ kind: "allow_always", optionId: "always", name: "Always allow" },
						{ kind: "reject_once", optionId: "deny", name: "Reject" },
					];
					if (promptCount !== 6) options.push({ kind: "allow_once", optionId: "allow", name: "Allow" });
					out({
						jsonrpc: "2.0",
						id: "approval",
						method: "session/request_permission",
						params: {
							sessionId: promptCount === 5 ? "foreign" : sessionId,
							toolCall: {
								toolCallId: promptCount === 4 ? "interaction_1" : "native-edit",
								title: promptCount === 7 ? "omp_mcp_list" : "Run edit_file?",
								kind: "edit",
								rawInput: { TargetFile: "demo.ts", ReplacementContent: "demo" },
							},
							options,
						},
					});
					break;
				}
				if (mode === "permission" || mode === "allow-only") {
					pendingId = id;
					const options = [{ kind: "allow_once", optionId: "allow", name: "Allow" }];
					if (mode === "permission") options.push({ kind: "reject_once", optionId: "deny", name: "Reject" });
					out({
						jsonrpc: "2.0",
						id: "approval",
						method: "session/request_permission",
						params: { sessionId, toolCall: { toolCallId: "tc-permission", title: "Edit?" }, options },
					});
					break;
				}
				if (mode === "prompt-error" || mode === "exit" || mode === "abort-exit") {
					notify("session/update", {
						sessionId,
						update: {
							sessionUpdate: "tool_call",
							toolCallId: "tc-open",
							kind: "edit",
							title: "Editing",
							status: "in_progress",
						},
					});
					if (mode === "prompt-error") fail(id, -32000, "Prompt failed");
					if (mode === "exit") {
						// Wait for the client to read the preceding update before simulating a crash.
						out({
							jsonrpc: "2.0",
							id: "exit-barrier",
							method: "session/request_permission",
							params: { sessionId, toolCall: { toolCallId: "tc-open" }, options: [] },
						});
					}
					break;
				}
				if (mode === "cancel") {
					notify("session/update", {
						sessionId,
						update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "starting" } },
					});
					// Keep reading stdin while the request is pending so cancel can actually arrive.
					pendingId = id;
					break;
				}
				if (mode === "denied") {
					// Approval-mode echo: pending frame (also carried in the
					// request_permission request), then the approval never
					// executed under this id, then a re-run under another id.
					notify("session/update", {
						sessionId,
						update: {
							sessionUpdate: "tool_call",
							toolCallId: "tc-denied",
							title: "Run edit_file?",
							kind: "edit",
							status: "pending",
							content: [{ type: "diff", path: "src/b.ts", oldText: "a\n", newText: "b\n" }],
							locations: [{ path: "/tmp/src/b.ts" }],
							rawInput: { TargetFile: "/tmp/src/b.ts", ReplacementContent: "b\n" },
						},
					});
					notify("session/update", {
						sessionId,
						update: {
							sessionUpdate: "tool_call_update",
							toolCallId: "tc-denied",
							status: "failed",
							rawOutput: "Tool call was approved but never executed.",
						},
					});
					notify("session/update", {
						sessionId,
						update: {
							sessionUpdate: "tool_call",
							toolCallId: "tc-retry",
							title: "Running edit_file",
							kind: "edit",
							status: "in_progress",
							rawInput: { file_path: "/tmp/src/b.ts" },
						},
					});
					notify("session/update", {
						sessionId,
						update: {
							sessionUpdate: "tool_call_update",
							toolCallId: "tc-retry",
							status: "completed",
							rawOutput: "Edited src/b.ts",
						},
					});
					respond(id, { stopReason: "end_turn" });
					break;
				}
				if (mode === "auto") {
					// Auto-approved run (captured wire): the approval echo (hex
					// id, carries the diff) is answered by execution under a
					// DIFFERENT `<sid>:1` id whose frames carry only the path,
					// then the echo closes with a failed "never executed"
					// tombstone. The card must appear once, under `:1`, with
					// the echo's diff, and the tombstone must not open a second.
					notify("session/update", {
						sessionId,
						update: {
							sessionUpdate: "tool_call",
							toolCallId: "tc-auto-echo",
							title: "Run create_file?",
							kind: "edit",
							status: "pending",
							content: [{ type: "diff", path: "hello.py", newText: 'print("Hello, World!")\n' }],
							locations: [{ path: "/tmp/hello.py" }],
							rawInput: { TargetFile: "/tmp/hello.py", CodeContent: 'print("Hello, World!")\n' },
						},
					});
					notify("session/update", {
						sessionId,
						update: {
							sessionUpdate: "tool_call",
							toolCallId: "sess-fake-1:1",
							title: "Running edit_file",
							kind: "edit",
							status: "in_progress",
							locations: [{ path: "/tmp/hello.py" }],
							rawInput: { file_path: "/tmp/hello.py" },
						},
					});
					notify("session/update", {
						sessionId,
						update: {
							sessionUpdate: "tool_call_update",
							toolCallId: "sess-fake-1:1",
							status: "completed",
							rawOutput: "Create hello.py",
						},
					});
					notify("session/update", {
						sessionId,
						update: {
							sessionUpdate: "tool_call_update",
							toolCallId: "tc-auto-echo",
							status: "failed",
							rawOutput: "Tool call was approved but never executed.",
						},
					});
					respond(id, { stopReason: "end_turn" });
					break;
				}
				if (process.env.ANTIGRAVITY_FAKE_PROMPT_ECHO === "1") {
					// Mirror the text blocks the client sent, so tests can assert
					// exactly what reached the agent (replay filter, model id, ...).
					const sentBlocks = (params.prompt ?? []) as { type?: string; text?: string }[];
					const echoed = sentBlocks
						.filter(block => block.type === "text")
						.map(block => block.text ?? "")
						.join("\n");
					notify("session/update", {
						sessionId,
						update: {
							sessionUpdate: "agent_message_chunk",
							content: {
								type: "text",
								text: `turn=${promptCount};mode=${currentModeId}\nPROMPT_ECHO_START\n${echoed}\nPROMPT_ECHO_END`,
							},
						},
					});
				}
				if (process.env.ANTIGRAVITY_FAKE_ECHO === "1") {
					notify("session/update", {
						sessionId,
						update: {
							sessionUpdate: "agent_message_chunk",
							content: { type: "text", text: `model=${currentModel};level=${currentLevel}` },
						},
					});
				}
				notify("session/update", {
					sessionId,
					update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "plan first" } },
				});
				// Mirror the official runtime's tool frames (captured wire):
				// kind + rawInput + diff content, then rawOutput on completion.
				notify("session/update", {
					sessionId,
					update: {
						sessionUpdate: "tool_call",
						toolCallId: "tc-1",
						title: "Run create_file?",
						kind: "edit",
						status: "pending",
						content: [{ type: "diff", path: "src/a.ts", newText: "console.log(1)\n" }],
						locations: [{ path: "/tmp/src/a.ts" }],
						rawInput: { TargetFile: "/tmp/src/a.ts", CodeContent: "console.log(1)\n" },
					},
				});
				notify("session/update", {
					sessionId,
					update: {
						sessionUpdate: "tool_call_update",
						toolCallId: "tc-1",
						status: "completed",
						rawOutput: "Created src/a.ts",
					},
				});
				notify("session/update", {
					sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } },
				});
				notify("session/update", {
					sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " world" } },
				});
				respond(id, {
					stopReason: "end_turn",
					usage: { totalTokens: 42, inputTokens: 40, outputTokens: 2, cachedReadTokens: 5 },
				});
				break;
			}
			default:
				fail(id, -32601, `method not found: ${method}`);
		}
	}
}

await main();
