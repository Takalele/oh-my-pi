import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ANTIGRAVITY_ACP_PATH_ENV } from "@oh-my-pi/pi-utils/antigravity";
import { antigravityAcpProviderSessionStateKey, streamAntigravityAcp } from "@oh-my-pi/pi-ai/providers/antigravity-acp";
import type { Context, Message, Model, ProviderSessionState, ToolResultMessage } from "@oh-my-pi/pi-ai/types";

const model: Model<"antigravity-acp"> = buildModel({
	id: "gemini-3.7-flash-high",
	name: "Gemini 3.7 Flash (High)",
	api: "antigravity-acp",
	provider: "antigravity",
	baseUrl: "https://antigravity.google",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
	supportsTools: true,
});

const context: Context = { messages: [{ role: "user", content: "hello agent", timestamp: Date.now() }] };

let configDir: string;
let previousConfigDir: string | undefined;
let previousFakePath: string | undefined;
let previousFakeMode: string | undefined;

beforeAll(async () => {
	configDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-antigravity-test-"));
	previousConfigDir = process.env.PI_CONFIG_DIR;
	previousFakePath = process.env[ANTIGRAVITY_ACP_PATH_ENV];
	previousFakeMode = process.env.ANTIGRAVITY_FAKE_MODE;
	process.env.PI_CONFIG_DIR = configDir;
});

afterAll(async () => {
	if (previousConfigDir === undefined) delete process.env.PI_CONFIG_DIR;
	else process.env.PI_CONFIG_DIR = previousConfigDir;
	if (previousFakePath === undefined) delete process.env[ANTIGRAVITY_ACP_PATH_ENV];
	else process.env[ANTIGRAVITY_ACP_PATH_ENV] = previousFakePath;
	if (previousFakeMode === undefined) delete process.env.ANTIGRAVITY_FAKE_MODE;
	else process.env.ANTIGRAVITY_FAKE_MODE = previousFakeMode;
	delete process.env.ANTIGRAVITY_FAKE_CHOICE_STYLE;
	delete process.env.ANTIGRAVITY_FAKE_ECHO;
	delete process.env.ANTIGRAVITY_FAKE_PROMPT_ECHO;
	await fs.rm(configDir, { recursive: true, force: true });
});

function useFakeAgent(mode?: string): void {
	process.env[ANTIGRAVITY_ACP_PATH_ENV] = path.join(import.meta.dir, "fixtures", "antigravity-acp-fake-agent.ts");
	if (mode === undefined) delete process.env.ANTIGRAVITY_FAKE_MODE;
	else process.env.ANTIGRAVITY_FAKE_MODE = mode;
	delete process.env.ANTIGRAVITY_FAKE_CHOICE_STYLE;
	delete process.env.ANTIGRAVITY_FAKE_ECHO;
	delete process.env.ANTIGRAVITY_FAKE_PROMPT_ECHO;
}

describe("antigravity-acp provider", () => {
	it.each(["quota", "quota-work", "quota-example"])("retries only an isolated quota notice: %s", async mode => {
		useFakeAgent(mode);
		const sessions = new Map<string, ProviderSessionState>();
		try {
			const stream = streamAntigravityAcp(model, context, { cwd: configDir, providerSessionState: sessions });
			let visible = "";
			for await (const event of stream) if (event.type === "text_delta") visible += event.delta;
			const result = await stream.result();
			if (mode === "quota") {
				expect(result.stopReason).toBe("error");
				expect(result.errorMessage).toContain("3 days, 3 hours");
				expect(visible).toBe("");
			} else {
				expect(result.stopReason).toBe("stop");
				expect(visible).toContain("Usage Limit Reached");
			}
		} finally {
			for (const session of sessions.values()) session.close();
		}
	});

	it("keeps unsolicited context separate from billing and compacts without inheriting chat permissions", async () => {
		useFakeAgent("compact");
		const sessions = new Map<string, ProviderSessionState>();
		let approvals = 0;
		try {
			const result = await streamAntigravityAcp(model, context, {
				cwd: configDir,
				sessionId: "chat",
				providerSessionState: sessions,
				permissionMode: "yolo",
				acpToolHost: {
					list: () => [],
					confirm: async () => false,
					call: async () => ({ content: [] }),
					async confirmNative() {
						approvals++;
						return true;
					},
				},
			}).result();
			expect(result.stopReason, result.errorMessage).toBe("stop");
			expect(result.usage.totalTokens).toBe(0);
			const state = sessions.get(antigravityAcpProviderSessionStateKey(configDir, "chat"));
			if (!state?.context) throw new Error("Missing ACP context");
			const live = state.context;
			expect(live.usage).toEqual({ used: 700, size: 1000 });
			expect(live.canCompact).toBe(true);
			await live.compact();
			expect(approvals).toBe(0);
			expect(live.usage).toEqual({ used: 0, size: 900 });
			expect(live.canCompact).toBe(false);
			await expect(live.compact()).rejects.toThrow("unavailable");
			state.close();
			expect(live.usage).toBeUndefined();
		} finally {
			for (const state of sessions.values()) state.close();
		}
	});

	it("invalidates a pre-compact snapshot when success returns billing but no new usage_update", async () => {
		useFakeAgent("compact-no-update");
		const sessions = new Map<string, ProviderSessionState>();
		const options = { cwd: configDir, providerSessionState: sessions };
		try {
			await streamAntigravityAcp(model, context, options).result();
			const live = sessions.get(antigravityAcpProviderSessionStateKey(configDir, undefined))?.context;
			if (!live) throw new Error("Missing ACP context");
			const warm = streamAntigravityAcp(model, context, options);
			await expect(live.compact()).rejects.toThrow("turn in progress");
			expect((await warm.result()).usage.totalTokens).toBe(42);
			expect(live.usage).toEqual({ used: 700, size: 1000 });
			await live.compact();
			expect(live.usage).toBeUndefined();
		} finally {
			for (const state of sessions.values()) state.close();
		}
	});

	it("holds exclusive prompt ownership through compact cancellation, then releases it", async () => {
		useFakeAgent("compact-cancel");
		const sessions = new Map<string, ProviderSessionState>();
		const options = { cwd: configDir, providerSessionState: sessions };
		try {
			await streamAntigravityAcp(model, context, options).result();
			const state = sessions.get(antigravityAcpProviderSessionStateKey(configDir, undefined));
			if (!state?.context) throw new Error("Missing ACP context");
			const live = state.context;
			const controller = new AbortController();
			const pending = live.compact(controller.signal);
			await expect(live.compact()).rejects.toThrow("turn in progress");
			const overlap = await streamAntigravityAcp(model, context, options).result();
			expect(overlap.errorMessage).toContain("turn in progress");
			controller.abort(new Error("user cancelled"));
			await expect(pending).rejects.toThrow("user cancelled");
			await expect(live.compact(controller.signal)).rejects.toThrow("user cancelled");
			expect((await streamAntigravityAcp(model, context, options).result()).stopReason).toBe("stop");
			expect(live.usage).toEqual({ used: 700, size: 1000 });
			const interrupted = live.compact();
			state.close();
			await expect(interrupted).rejects.toThrow();
			expect(live.canCompact).toBe(false);
			expect(sessions.size).toBe(0);
		} finally {
			for (const state of sessions.values()) state.close();
		}
	});

	it("only shares a skill after a fresh decision for each request in a reused session", async () => {
		useFakeAgent("bridge");
		const sessions = new Map<string, ProviderSessionState>();
		const calls: string[] = [];
		const approvals: unknown[] = [];
		try {
			for (const allow of [true, false]) {
				const message = await streamAntigravityAcp(model, context, {
					cwd: configDir,
					providerSessionState: sessions,
					acpToolHost: {
						list: () => [{ name: "skills_read", description: "Read a skill", inputSchema: { type: "object" } }],
						async confirm(title, args) {
							approvals.push([title, args]);
							return allow;
						},
						async call(name, args) {
							calls.push(`${name}:${args.name}`);
							return { content: [{ type: "text", text: "demo-body" }] };
						},
					},
				}).result();
				expect(message.stopReason, message.errorMessage).toBe("stop");
				expect(JSON.stringify(message.content).includes("demo-body")).toBe(allow);
			}
			expect(calls).toEqual(["skills_read:demo"]);
			expect(approvals).toEqual([
				["omp_skills_read", { name: "demo" }],
				["omp_skills_read", { name: "demo" }],
			]);
		} finally {
			for (const state of sessions.values()) state.close();
		}
	});

	it("keeps chat usable without forwarding HTTP MCP to an incompatible agent", async () => {
		useFakeAgent("no-http");
		const sessions = new Map<string, ProviderSessionState>();
		try {
			const result = await streamAntigravityAcp(model, context, {
				cwd: configDir,
				providerSessionState: sessions,
				acpToolHost: {
					list: () => [{ name: "skills_list", description: "List skills", inputSchema: { type: "object" } }],
					confirm: async () => false,
					call: async () => ({ content: [] }),
				},
			}).result();
			expect(result.stopReason, result.errorMessage).toBe("stop");
		} finally {
			for (const state of sessions.values()) state.close();
		}
	});

	it("rejects overlapping starts and ignores close from a replaced session", async () => {
		useFakeAgent();
		const sessions = new Map<string, ProviderSessionState>();
		const options = { cwd: configDir, providerSessionState: sessions };
		const first = streamAntigravityAcp(model, context, options);
		const stale = [...sessions.values()][0];
		const overlap = await streamAntigravityAcp(model, context, options).result();
		expect(overlap.errorMessage).toContain("turn in progress");
		expect((await first.result()).stopReason).toBe("stop");
		stale.close();
		const next = streamAntigravityAcp(model, context, options);
		stale.close();
		expect((await next.result()).stopReason).toBe("stop");
		expect(sessions.size).toBe(1);
		for (const state of sessions.values()) state.close();
	});

	it("aborts before startup and while startup is pending without sending a prompt", async () => {
		useFakeAgent();
		for (const preAborted of [true, false]) {
			const sessions = new Map<string, ProviderSessionState>();
			const controller = new AbortController();
			if (preAborted) controller.abort();
			const stream = streamAntigravityAcp(model, context, {
				cwd: configDir,
				providerSessionState: sessions,
				signal: controller.signal,
			});
			controller.abort();
			expect(await stream.result()).toMatchObject({ stopReason: "aborted", content: [] });
			expect(sessions.size).toBe(0);
		}
	});

	for (const mode of ["prompt-error", "exit", "abort-exit"]) {
		it(`pairs unfinished calls once before the terminal event on ${mode}`, async () => {
			useFakeAgent(mode);
			const sessions = new Map<string, ProviderSessionState>();
			const controller = new AbortController();
			const results: ToolResultMessage[] = [];
			const events: string[] = [];
			const stream = streamAntigravityAcp(model, context, {
				cwd: configDir,
				providerSessionState: sessions,
				signal: controller.signal,
				cursorOnToolResult: result => {
					results.push(result);
					return result;
				},
			});
			for await (const event of stream) {
				events.push(event.type);
				if (mode === "abort-exit" && event.type === "toolcall_start") controller.abort();
			}
			expect((await stream.result()).stopReason).toBe(mode === "abort-exit" ? "aborted" : "error");
			expect(events).toEqual(["start", "toolcall_start", "toolcall_end", "error"]);
			expect(results).toEqual([expect.objectContaining({ toolCallId: "tc-open", isError: true })]);
			expect(sessions.size).toBe(0);
		});
	}

	for (const mode of ["no-modes", "mode-error"]) {
		it(`fails closed before prompting on ${mode}`, async () => {
			useFakeAgent(mode);
			const sessions = new Map<string, ProviderSessionState>();
			const result = await streamAntigravityAcp(model, context, {
				cwd: configDir,
				providerSessionState: sessions,
			}).result();
			expect(result.errorMessage).toContain("permission mode");
			expect(result.content).toEqual([]);
			expect(sessions.size).toBe(0);
		});
	}

	it("applies live native decisions without MCP, refusing stale, persistent and interaction requests", async () => {
		useFakeAgent("native");
		const sessions = new Map<string, ProviderSessionState>();
		const decisions: unknown[] = [];
		try {
			for (const [index, expected] of ["allow", "deny", "deny", "deny", "cancelled", "deny", "deny"].entries()) {
				const result = await streamAntigravityAcp(model, context, {
					cwd: configDir,
					providerSessionState: sessions,
					acpToolHost: {
						list: () => [],
						confirm: async () => false,
						call: async () => ({ content: [] }),
						async confirmNative(request) {
							decisions.push(request.kind);
							if (index === 2) throw new Error("UI closed");
							return index !== 1;
						},
					},
				}).result();
				expect(JSON.stringify(result.content)).toContain(`decision=${expected};turn=${index + 1}`);
			}
			expect(decisions).toEqual(["edit", "edit", "edit"]);
		} finally {
			for (const state of sessions.values()) state.close();
		}
	});

	for (const mode of ["other-auth", "permission", "allow-only"]) {
		it(`uses only personal auth and never grants agent permission: ${mode}`, async () => {
			useFakeAgent(mode);
			const sessions = new Map<string, ProviderSessionState>();
			const result = await streamAntigravityAcp(model, context, {
				cwd: configDir,
				providerSessionState: sessions,
			}).result();
			for (const state of sessions.values()) state.close();
			expect(result.stopReason).toBe("stop");
		});
	}

	it("mirrors an agent tool call as a resolved toolCall block with a paired result", async () => {
		useFakeAgent();
		const sessions = new Map<string, ProviderSessionState>();
		const events: string[] = [];
		const results: ToolResultMessage[] = [];
		const stream = streamAntigravityAcp(model, context, {
			cwd: configDir,
			sessionId: "omp-session-1",
			providerSessionState: sessions,
			cursorOnToolResult: result => {
				results.push(result);
				return result;
			},
		});
		for await (const event of stream) events.push(event.type);
		const result = await stream.result();

		// Direction B: the agent's own edit renders as a real tool card
		// (toolcall_start/end between the thinking and text blocks), and its
		// result pairs through cursorOnToolResult like Cursor's exec channel.
		expect(events.slice(1, -1)).toEqual([
			"thinking_start",
			"thinking_delta",
			"thinking_end",
			"toolcall_start",
			"toolcall_end",
			"text_start",
			"text_delta",
			"text_delta",
			"text_end",
		]);
		expect(result.stopReason).toBe("stop");
		expect(result.content.map(block => block.type)).toEqual(["thinking", "toolCall", "text"]);
		const thinking = result.content.find(block => block.type === "thinking");
		expect(thinking?.type === "thinking" && thinking.thinking).toContain("plan first");
		// The mirrored block maps ACP kind "edit" onto omp's `edit` card and
		// carries the diff for the renderer.
		const call = result.content.find(block => block.type === "toolCall");
		expect(call?.type === "toolCall" && call.name).toBe("edit");
		expect(call?.type === "toolCall" && call.arguments).toMatchObject({
			path: "/tmp/src/a.ts",
			newText: "console.log(1)\n",
		});
		// Paired result: exactly one, built from rawOutput, routed via the sink.
		expect(results).toEqual([
			expect.objectContaining({
				toolCallId: "tc-1",
				toolName: "edit",
				isError: false,
				content: [{ type: "text", text: "Created src/a.ts" }],
			}),
		]);
		const text = result.content.find(block => block.type === "text");
		expect(text?.type === "text" && text.text).toBe("Hello world");
		// Usage from the PromptResponse; cost stays zero (plan subscription).
		expect(result.usage).toMatchObject({
			input: 40,
			output: 2,
			cacheRead: 5,
			totalTokens: 42,
			cost: { total: 0 },
		});
		const live = sessions.get(antigravityAcpProviderSessionStateKey(configDir, "omp-session-1"))?.context;
		expect(live?.usage).toBeUndefined();
		expect(live?.canCompact).toBe(false);
		for (const state of sessions.values()) state.close();
		sessions.clear();
	});

	it("drops a permission echo whose approval never executed and keeps the re-run card", async () => {
		useFakeAgent("denied");
		const sessions = new Map<string, ProviderSessionState>();
		const results: ToolResultMessage[] = [];
		const stream = streamAntigravityAcp(model, context, {
			cwd: configDir,
			sessionId: "omp-session-denied",
			providerSessionState: sessions,
			cursorOnToolResult: result => {
				results.push(result);
				return result;
			},
		});
		for await (const event of stream) void event;
		const result = await stream.result();

		// The echoed `Run edit_file?` call ended failed ("approved but never
		// executed") without ever running: no card, no failed result. Only the
		// re-run under a new id is mirrored.
		const calls = result.content.filter(block => block.type === "toolCall");
		expect(calls).toHaveLength(1);
		expect(calls[0].type === "toolCall" && calls[0].id).toBe("tc-retry");
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({ toolCallId: "tc-retry", isError: false });
		for (const state of sessions.values()) state.close();
		sessions.clear();
	});

	it("carries the approval echo diff into the auto-approved card under the exec id", async () => {
		useFakeAgent("auto");
		const sessions = new Map<string, ProviderSessionState>();
		const results: ToolResultMessage[] = [];
		const stream = streamAntigravityAcp(model, context, {
			cwd: configDir,
			sessionId: "omp-session-auto",
			providerSessionState: sessions,
			cursorOnToolResult: result => {
				results.push(result);
				return result;
			},
		});
		for await (const event of stream) void event;
		const result = await stream.result();

		// Auto-approved run: the echo (hex id) carries the diff, the run
		// happens under `sess-fake-1:1` without one, and the echo closes
		// with a "never executed" tombstone. One card, diff merged in, and
		// the tombstone opened nothing.
		const calls = result.content.filter(block => block.type === "toolCall");
		expect(calls).toHaveLength(1);
		const call = calls[0];
		expect(call?.type === "toolCall" && call.id).toBe("sess-fake-1:1");
		expect(call?.type === "toolCall" && call.arguments).toMatchObject({
			path: "/tmp/hello.py",
			newText: 'print("Hello, World!")\n',
		});
		expect(results).toHaveLength(1);
		expect(results[0]).toMatchObject({
			toolCallId: "sess-fake-1:1",
			toolName: "edit",
			isError: false,
			details: { op: "create", path: "/tmp/hello.py" },
		});
		const diff = (results[0].details as { diff?: string } | undefined)?.diff ?? "";
		expect(diff).toMatch(/^\+1\|print\("Hello, World!"\)/m);
		for (const state of sessions.values()) state.close();
		sessions.clear();
	});

	it("missing runtime surfaces the install hint instead of an implicit download", async () => {
		delete process.env[ANTIGRAVITY_ACP_PATH_ENV];
		delete process.env.ANTIGRAVITY_FAKE_MODE;
		const sessions = new Map<string, ProviderSessionState>();
		const result = await streamAntigravityAcp(model, context, {
			cwd: configDir,
			sessionId: "omp-session-missing",
			providerSessionState: sessions,
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("omp antigravity install");
	});

	it("signed-out binary surfaces the sign-in link and points at /login", async () => {
		useFakeAgent("signed-out");
		const sessions = new Map<string, ProviderSessionState>();
		const result = await streamAntigravityAcp(model, context, {
			cwd: configDir,
			sessionId: "omp-session-signedout",
			providerSessionState: sessions,
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("/login antigravity");
		expect(result.errorMessage).toContain("accounts.google.com/o/oauth2");
		expect(sessions.size).toBe(0);
	});

	it("exact model id is selected when the agent lists it", async () => {
		useFakeAgent();
		process.env.ANTIGRAVITY_FAKE_CHOICE_STYLE = "sku";
		process.env.ANTIGRAVITY_FAKE_ECHO = "1";
		const proModel: Model<"antigravity-acp"> = { ...model, id: "gemini-pro-agent" };
		const sessions = new Map<string, ProviderSessionState>();
		const result = await streamAntigravityAcp(proModel, context, {
			cwd: configDir,
			sessionId: "omp-session-pro",
			providerSessionState: sessions,
		}).result();
		expect(result.stopReason).toBe("stop");
		const text = result.content.find(block => block.type === "text");
		expect(text?.type === "text" && text.text).toContain("model=gemini-pro-agent");
		for (const state of sessions.values()) state.close();
		sessions.clear();
	});

	it("tiered SKU falls back to the family base id and carries the tier in thought_level", async () => {
		useFakeAgent();
		process.env.ANTIGRAVITY_FAKE_CHOICE_STYLE = "base";
		process.env.ANTIGRAVITY_FAKE_ECHO = "1";
		const lowModel: Model<"antigravity-acp"> = { ...model, id: "gemini-3.7-flash-low" };
		const sessions = new Map<string, ProviderSessionState>();
		const result = await streamAntigravityAcp(lowModel, context, {
			cwd: configDir,
			sessionId: "omp-session-low",
			providerSessionState: sessions,
		}).result();
		expect(result.stopReason).toBe("stop");
		const text = result.content.find(block => block.type === "text");
		// Runtime 1.4 lists family bases; the tier travels as thought_level=low.
		expect(text?.type === "text" && text.text).toContain("model=gemini-3.7-flash;level=low");
		for (const state of sessions.values()) state.close();
		sessions.clear();
	});

	it("replays this provider's own history but omits foreign-model assistant turns", async () => {
		useFakeAgent("no-config");
		process.env.ANTIGRAVITY_FAKE_PROMPT_ECHO = "1";
		const emptyUsage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const messages: Message[] = [
			{ role: "user", content: "earlier question", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "text", text: "earlier antigravity answer" }],
				api: "antigravity-acp",
				provider: "antigravity",
				model: "gemini-3.7-flash-high",
				usage: emptyUsage,
				stopReason: "stop",
				timestamp: 2,
			},
			{ role: "user", content: "switched-provider question", timestamp: 3 },
			{
				role: "assistant",
				content: [{ type: "text", text: "foreign model answer" }],
				api: "openai-completions",
				provider: "openai",
				model: "gpt-x",
				usage: emptyUsage,
				stopReason: "stop",
				timestamp: 4,
			},
			{ role: "user", content: "current turn", timestamp: 5 },
		];
		const sessions = new Map<string, ProviderSessionState>();
		const result = await streamAntigravityAcp(
			model,
			{ messages },
			{
				cwd: configDir,
				sessionId: "omp-session-replay",
				permissionMode: "auto_edit",
				providerSessionState: sessions,
			},
		).result();
		const text = result.content.find(block => block.type === "text");
		const echoed = text?.type === "text" ? text.text : "";
		// User turns replay (they are the user's own words on every provider)…
		expect(echoed).toContain("User: earlier question");
		expect(echoed).toContain("User: switched-provider question");
		expect(echoed).toContain("current turn");
		// …own-provider assistant turns replay…
		expect(echoed).toContain("Assistant: earlier antigravity answer");
		// …but a foreign model's assistant output never reaches the agent.
		expect(echoed).not.toContain("foreign model answer");
		expect(echoed).toContain("turn=1;mode=auto_edit");
		const warm = await streamAntigravityAcp(
			model,
			{
				messages: [...messages, result, { role: "user", content: "follow up", timestamp: 6 }],
			},
			{ cwd: configDir, sessionId: "omp-session-replay", providerSessionState: sessions },
		).result();
		const second = warm.content.find(block => block.type === "text");
		expect(second?.text).toBe("turn=2;mode=default\nPROMPT_ECHO_START\nfollow up\nPROMPT_ECHO_END");
		for (const state of sessions.values()) state.close();
		sessions.clear();
	});

	it("sends only current advisor reviews before the user or standalone after the assistant", async () => {
		useFakeAgent("no-config");
		process.env.ANTIGRAVITY_FAKE_PROMPT_ECHO = "1";
		const sessions = new Map<string, ProviderSessionState>();
		const options = { cwd: configDir, sessionId: "omp-session-advisor", providerSessionState: sessions };
		const systemPrompt = ["private system instruction"];
		const developer = { role: "developer", attribution: "agent", content: "private developer instruction" } as const;
		const messages: Message[] = [
			{ ...developer, timestamp: 1 },
			{ ...developer, advisorReview: true, content: "Check the input bounds", timestamp: 2 },
			{ role: "user", content: "Review the parser", timestamp: 3 },
		];
		try {
			const first = await streamAntigravityAcp(model, { systemPrompt, messages }, options).result();
			expect(first.stopReason, first.errorMessage).toBe("stop");
			const prompt = first.content.find(block => block.type === "text")?.text;
			expect(prompt).toMatch(/Check the input bounds[\s\S]*Review the parser/);
			expect(prompt).not.toContain(developer.content);
			expect(prompt).not.toContain(systemPrompt[0]);

			const standalone = await streamAntigravityAcp(
				model,
				{
					systemPrompt,
					messages: [
						...messages,
						first,
						{ ...developer, timestamp: 4 },
						{ ...developer, advisorReview: true, content: "Check empty tokens", timestamp: 5 },
					],
				},
				options,
			).result();
			expect(standalone.stopReason, standalone.errorMessage).toBe("stop");
			const followUp = standalone.content.find(block => block.type === "text")?.text;
			expect(followUp).toContain("Check empty tokens");
			expect(followUp).not.toContain("Review the parser");
			expect(followUp).not.toContain("Check the input bounds");
			expect(followUp).not.toContain(developer.content);
			expect(followUp).not.toContain(systemPrompt[0]);
		} finally {
			for (const state of sessions.values()) state.close();
		}
	});

	it("sends each changed app context snapshot once without forwarding generic developer notes", async () => {
		useFakeAgent("no-config");
		process.env.ANTIGRAVITY_FAKE_PROMPT_ECHO = "1";
		const sessions = new Map<string, ProviderSessionState>();
		let goal = "Reduce parser latency";
		const options = {
			cwd: configDir,
			sessionId: "omp-session-app-context",
			providerSessionState: sessions,
			acpToolHost: {
				list: () => [],
				confirm: async () => false,
				call: async () => ({ content: [] }),
				appContext: () => [{ key: "goal", text: goal }],
			},
		};
		const messages: Message[] = [];
		const turn = async (content: string) => {
			messages.push(
				{ role: "developer", attribution: "agent", content: "private developer note", timestamp: messages.length },
				{ role: "user", content, timestamp: messages.length + 1 },
			);
			const result = await streamAntigravityAcp(model, { messages }, options).result();
			expect(result.stopReason, result.errorMessage).toBe("stop");
			messages.push(result);
			const prompt = result.content.find(block => block.type === "text")?.text;
			expect(prompt).toContain(content);
			expect(prompt).not.toContain("private developer note");
			return prompt;
		};
		try {
			const first = await turn("Profile the parser");
			expect(first?.match(/Reduce parser latency/g)).toEqual([goal]);
			expect(await turn("Show the timings")).not.toContain(goal);

			goal = "Reduce memory usage";
			const changed = await turn("Inspect allocations");
			expect(changed?.match(/Reduce memory usage/g)).toEqual([goal]);
			expect(changed).not.toContain("Reduce parser latency");
			expect(await turn("Show the heap profile")).not.toContain(goal);
		} finally {
			for (const state of sessions.values()) state.close();
		}
	});

	it("delivers only marked subagent results after the assistant without replaying the prior user", async () => {
		useFakeAgent("no-config");
		process.env.ANTIGRAVITY_FAKE_PROMPT_ECHO = "1";
		const sessions = new Map<string, ProviderSessionState>();
		const options = { cwd: configDir, sessionId: "omp-session-subagent", providerSessionState: sessions };
		const messages: Message[] = [{ role: "user", content: "Investigate the parser", timestamp: 1 }];
		try {
			const first = await streamAntigravityAcp(model, { messages }, options).result();
			expect(first.stopReason, first.errorMessage).toBe("stop");
			const ordinary: ToolResultMessage = {
				role: "toolResult",
				toolCallId: "task-1",
				toolName: "task",
				content: [{ type: "text", text: "Unmarked task output" }],
				isError: false,
				timestamp: 2,
			};
			messages.push(first, ordinary, {
				...ordinary,
				toolCallId: "task-2",
				subagentResult: true,
				content: [{ type: "text", text: "Empty tokens cause a loop" }],
				timestamp: 3,
			});
			const followUp = await streamAntigravityAcp(model, { messages }, options).result();
			expect(followUp.stopReason, followUp.errorMessage).toBe("stop");
			const prompt = followUp.content.find(block => block.type === "text")?.text;
			expect(prompt).toContain("Empty tokens cause a loop");
			expect(prompt).not.toContain("Unmarked task output");
			expect(prompt).not.toContain("Investigate the parser");
		} finally {
			for (const state of sessions.values()) state.close();
		}
	});

	it("a model the account does not serve fails with an account-scoped error", async () => {
		useFakeAgent();
		process.env.ANTIGRAVITY_FAKE_CHOICE_STYLE = "sku";
		const missingModel: Model<"antigravity-acp"> = { ...model, id: "gemini-3.8-flash-high" };
		const sessions = new Map<string, ProviderSessionState>();
		const result = await streamAntigravityAcp(missingModel, context, {
			cwd: configDir,
			sessionId: "omp-session-missing-model",
			providerSessionState: sessions,
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("unavailable for this Google account");
		expect(sessions.size).toBe(0);
	});

	it("caller abort cancels the prompt and ends the stream aborted", async () => {
		useFakeAgent("cancel");
		const sessions = new Map<string, ProviderSessionState>();
		const controller = new AbortController();
		const stream = streamAntigravityAcp(model, context, {
			cwd: configDir,
			sessionId: "omp-session-cancel",
			providerSessionState: sessions,
			signal: controller.signal,
		});
		// Abort at the first streamed event — the fake agent emits its opening
		// thought before holding the prompt, so "prompt is running" is an
		// awaited signal, not a guessed sleep.
		let aborted = false;
		for await (const event of stream) {
			if (!aborted && event.type === "thinking_delta") {
				aborted = true;
				controller.abort();
			}
		}
		expect(aborted).toBe(true);
		const result = await stream.result();
		expect(result.stopReason).toBe("aborted");
		for (const state of sessions.values()) state.close();
		sessions.clear();
	});
});
