import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { AcpToolHost } from "@oh-my-pi/pi-ai/types";
import { collectAcpAppContext } from "../src/acp-app-context";
import { createAcpToolHost } from "../src/acp-tool-host";
import { createNoOpUIContext } from "../src/extensibility/extensions/noop-ui-context";
import { Settings } from "../src/config/settings";
import type { AgentSession } from "../src/session/agent-session";
import { CONTEXT_NOTES_ENTRY_TYPE } from "../src/session/context-notes";
import { initTheme } from "../src/ui/theme/service";
import { writeLocalUrl } from "./helpers/agent-session-8";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

async function requestHost(session: AgentSession): Promise<AcpToolHost | undefined> {
	const model = createMockModel({ responses: [{ content: ["done"] }] });
	const requests: (AcpToolHost | undefined)[] = [];
	session.agent.streamFn = (modelInfo, context, options) => {
		requests.push(options?.acpToolHost);
		return model.stream(modelInfo, context, options);
	};
	await session.prompt("hello");
	expect(requests).toHaveLength(1);
	return requests[0];
}

describe("ACP session host", () => {
	initTheme();
	const kit = new LeanSessionKit("pi-acp-host-", { keys: ["openai"] });
	const skills = [
		{
			name: "guide",
			description: "Guide",
			filePath: kit.dir.join("SKILL.md"),
			baseDir: kit.dir.path(),
			source: "test",
		},
	];
	afterEach(() => kit.disposeSessions());
	afterAll(() => kit[Symbol.asyncDispose]());

	it("never grants extra tools to an explicit restricted session", async () => {
		const session = await kit.start({ skills, restrictToolNames: true, toolNames: ["read"] });
		expect(await requestHost(session)).toBeUndefined();
	});

	it("exposes session skills, not builtins, and revokes access on disposal", async () => {
		const session = await kit.start({ skills, toolNames: ["read"] });
		const host = (await requestHost(session))!;
		const { signal } = new AbortController();
		expect(
			host
				.list()
				.map(tool => tool.name)
				.sort(),
		).toEqual(["skills_list", "skills_read"]);
		expect(JSON.stringify((await host.call("skills_list", {}, signal)).content)).toContain("guide");
		expect((await host.call("read", {}, signal)).isError).toBe(true);
		await session.dispose();
		expect(host.list()).toEqual([]);
		expect((await host.call("skills_list", {}, signal)).isError).toBe(true);
	});

	it("shares only loaded visible project files, not unrelated prompt text or global rules", async () => {
		const file = { path: kit.dir.join("AGENTS.md"), content: "Keep source portable." };
		const contextFiles = [file, { path: "../private.md", content: "Outside project" }];
		const session = await kit.start({ contextFiles, appendSystemPrompt: "Private harness instructions" });
		const host = (await requestHost(session))!;
		expect(await host.appContext!()).toEqual([{ key: `rules:${file.path}`, text: file.content }]);
		await session.dispose();
		expect(await host.appContext!()).toEqual([]);
		const hidden = await kit.start({ contextFiles, systemPrompt: "Replacement harness" });
		expect(await (await requestHost(hidden))!.appContext!()).toEqual([]);
	});

	it("sanitizes rule identifiers and bodies and omits disabled notes and unmounted tasks", async () => {
		const contextFiles = [{ path: "sensitive.md", content: "Keep sensitive private" }];
		const settings = Settings.isolated({ "compaction.experimentalContextManagement": false, "todo.enabled": true });
		const session = await kit.start({ contextFiles, settings, toolNames: ["read"] });
		session.sessionManager.appendCustomEntry(CONTEXT_NOTES_ENTRY_TYPE, { version: 1, text: "private notebook" });
		session.setTodoPhases([{ name: "Private", tasks: [{ status: "pending", content: "Hidden task" }] }]);
		const snapshot = await collectAcpAppContext(
			session,
			() => contextFiles,
			text => text.replaceAll("sensitive", "[masked]"),
		);
		expect(snapshot).toEqual([{ key: "rules:[masked].md", text: "Keep [masked] private" }]);
	});

	it("never treats a draft path as approval or retains approval across re-entry", async () => {
		const session = await kit.start();
		const host = (await requestHost(session))!;
		const planFilePath = session.getPlanReferencePath();
		writeLocalUrl(session.sessionManager, planFilePath, "# Reviewed steps");
		expect(await host.appContext!()).toEqual([]);
		session.setPlanReferencePath(planFilePath);
		session.markPlanReferenceSent();
		expect(await host.appContext!()).toEqual([{ key: "plan", text: "# Reviewed steps" }]);
		session.setPlanModeState({ enabled: true, planFilePath });
		expect(await host.appContext!()).toEqual([]);
		session.setPlanModeState(undefined);
		expect(await host.appContext!()).toEqual([]);
	});

	it("projects live objective, current notebook and visible todo progress without harness reminders", async () => {
		const settings = Settings.isolated({ "compaction.experimentalContextManagement": true, "todo.enabled": true });
		const session = await kit.start({ settings, toolNames: ["todo", "context_notes"] });
		const host = (await requestHost(session))!;
		const goal = {
			id: "goal-id",
			objective: "Finish release",
			status: "active" as const,
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: 1,
			updatedAt: 1,
		};
		session.setGoalModeState({ enabled: true, mode: "active", goal });
		session.sessionManager.appendCustomEntry(CONTEXT_NOTES_ENTRY_TYPE, { version: 1, text: "old" });
		session.sessionManager.appendCustomEntry(CONTEXT_NOTES_ENTRY_TYPE, { version: 1, text: "release branch" });
		session.setTodoPhases([{ name: "Ship", tasks: [{ status: "in_progress", content: "Tag", details: "hidden" }] }]);
		expect(await host.appContext!()).toEqual([
			{ key: "goal", text: goal.objective },
			{ key: "notes", text: "release branch" },
			{ key: "todo", text: "Ship\n[in_progress] Tag" },
		]);
		session.setGoalModeState({ enabled: true, mode: "active", goal: { ...goal, status: "paused" } });
		session.sessionManager.appendResetBoundary();
		session.setTodoPhases([{ name: "Ship", tasks: [{ status: "completed", content: "Tag" }] }]);
		expect(await host.appContext!()).toEqual([{ key: "todo", text: "Ship\n[completed] Tag" }]);
	});

	describe("native permissions", () => {
		const toolNames = ["read", "edit", "write", "bash"];
		const { signal } = new AbortController();
		const toolCallId = "native";
		const read = { toolCallId, kind: "read", rawInput: { AbsolutePath: "demo.ts" } } as const;
		const url = "https://example.com/";
		const fetchUrl = {
			toolCallId,
			kind: "fetch" as const,
			title: "Run read_url_content?",
			rawInput: { Url: url },
			content: [{ type: "content" as const, content: { type: "text" as const, text: url } }],
		};
		const edit = {
			toolCallId,
			kind: "edit",
			title: "Run edit_file?",
			rawInput: { TargetFile: "demo.ts", ReplacementContent: "demo" },
		} as const;
		const write = { ...edit, rawInput: { TargetFile: "demo.ts", CodeContent: "demo" } };
		const remove = { toolCallId, kind: "delete" as const, locations: [{ path: "demo.ts" }] };
		const execute = { toolCallId, kind: "execute", rawInput: { CommandLine: "echo hello" } } as const;
		const other = { toolCallId, kind: "other", title: "omp_skills_list" } as const;

		it.each(["default", "always-ask", "write", "yolo"])("applies %s without a UI", async mode => {
			const settings = Settings.isolated(mode === "default" ? {} : { "tools.approvalMode": mode });
			const session = await kit.start({ settings, toolNames });
			const confirm = (await requestHost(session))!.confirmNative!;
			expect(await confirm(read, signal)).toBe(true);
			expect(await confirm(fetchUrl, signal)).toBe(true);
			for (const request of [edit, write, remove]) {
				expect(await confirm(request, signal)).toBe(mode !== "always-ask");
			}
			expect(await confirm(execute, signal)).toBe(mode === "default" || mode === "yolo");
			expect(await confirm(other, signal)).toBe(false);
		});

		it("uses read's public and private URL rules in cached mode", async () => {
			const settings = Settings.isolated({ "tools.approvalMode": "always-ask-cached" });
			const session = await kit.start({ settings, toolNames });
			const confirm = (await requestHost(session))!.confirmNative!;
			expect(await confirm(fetchUrl, signal)).toBe(true);
			const fetch = { toolCallId, kind: "fetch" as const };
			expect(await confirm({ ...fetch, rawInput: { Url: "http://example.com/docs" } }, signal)).toBe(true);
			expect(await confirm({ ...fetch, rawInput: { Url: "http://localhost/" } }, signal)).toBe(false);
		});

		it("never auto-approves search or infers a URL read from display text", async () => {
			const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
			const session = await kit.start({ settings, toolNames });
			const confirm = (await requestHost(session))!.confirmNative!;
			expect(await confirm({ ...fetchUrl, rawInput: { Query: url } }, signal)).toBe(false);
			expect(await confirm({ ...fetchUrl, rawInput: undefined }, signal)).toBe(false);
			expect(await confirm({ ...read, rawInput: { path: url } }, signal)).toBe(false);
		});

		it("rejects unsafe or mixed URL fetches and disabled read without prompting", async () => {
			const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
			const { session, setToolUIContext } = await kit.create({ settings, hasUI: true, toolNames });
			const confirm = (await requestHost(session))!.confirmNative!;
			const ui = createNoOpUIContext(() => false);
			let asked = false;
			ui.confirm = async () => (asked = true);
			setToolUIContext(ui, true);
			for (const rawInput of [
				{ Url: "file:///private" },
				{ Url: "https://" },
				{ Url: "https://user:pass@example.com/" },
				{ Url: `${url}\n` },
				{ Url: `${url};private` },
				{ Url: [url] },
				{ Url: url, url: "https://other.example/" },
				{ Url: url, CommandLine: "pwd" },
				{ Url: url, method: "POST" },
			]) {
				expect(await confirm({ ...fetchUrl, rawInput, content: [] }, signal)).toBe(false);
			}
			expect(await confirm({ ...fetchUrl, locations: [{ path: "demo.ts" }] }, signal)).toBe(false);
			expect(await confirm({ ...fetchUrl, content: [{ type: "terminal", terminalId: "t" }] }, signal)).toBe(false);
			await session.setActiveToolsByName(["bash"]);
			expect(await confirm(fetchUrl, signal)).toBe(false);
			expect(asked).toBe(false);
			expect(await confirm({ toolCallId, kind: "fetch", rawInput: { Query: "example" } }, signal)).toBe(true);
			expect(asked).toBe(true);
		});

		it.each(["deny", "prompt"] as const)("honors read %s for URL fetches in yolo", async policy => {
			const settings = Settings.isolated({ "tools.approvalMode": "yolo", "tools.approval": { read: policy } });
			const { session, setToolUIContext } = await kit.create({ settings, hasUI: true, toolNames });
			const confirm = (await requestHost(session))!.confirmNative!;
			const ui = createNoOpUIContext(() => false);
			let details = "";
			ui.confirm = async (_, message) => {
				details = message;
				return true;
			};
			setToolUIContext(ui, false);
			expect(await confirm(fetchUrl, signal)).toBe(false);
			setToolUIContext(ui, true);
			expect(await confirm(fetchUrl, signal)).toBe(policy === "prompt");
			if (policy === "prompt") expect(details).toContain(url);
			else expect(details).toBe("");
		});

		it("requires enabled tools and rejects conflicting or missing targets even in yolo", async () => {
			const session = await kit.start({ settings: Settings.isolated({ "tools.approvalMode": "yolo" }), toolNames });
			const confirm = (await requestHost(session))!.confirmNative!;
			expect(await confirm({ ...execute, rawInput: {} }, signal)).toBe(false);
			expect(await confirm({ ...execute, rawInput: { command: "echo hi", CommandLine: "pwd" } }, signal)).toBe(
				false,
			);
			expect(await confirm({ ...edit, locations: [{ path: "other.ts" }] }, signal)).toBe(false);
			expect(await confirm({ ...read, rawInput: { path: "demo.ts", command: "pwd" } }, signal)).toBe(false);
			await session.setActiveToolsByName(["read"]);
			expect(await confirm(read, signal)).toBe(true);
			for (const request of [edit, write, remove, execute]) expect(await confirm(request, signal)).toBe(false);
		});

		it("honors bash patterns and restricted file and working directories in yolo", async () => {
			const settings = Settings.isolated({
				"tools.approvalMode": "yolo",
				"tools.restrictedFolders": [kit.dir.join("private")],
				"bash.patterns": [{ match: "echo hello", approval: "deny" }],
			});
			const session = await kit.start({ settings, toolNames });
			const confirm = (await requestHost(session))!.confirmNative!;
			const path = "private/file";
			expect(await confirm(execute, signal)).toBe(false);
			expect(await confirm({ ...execute, rawInput: { command_line: "pwd" } }, signal)).toBe(true);
			expect(await confirm({ ...execute, rawInput: { command: "pwd", Cwd: "private" } }, signal)).toBe(false);
			expect(await confirm({ ...read, rawInput: { file_path: path } }, signal)).toBe(false);
			expect(await confirm({ ...edit, rawInput: { TargetFile: path } }, signal)).toBe(false);
			expect(await confirm({ ...write, rawInput: { path, content: "demo" } }, signal)).toBe(false);
			expect(await confirm({ ...remove, locations: [{ path }] }, signal)).toBe(false);
		});

		it("never prompts on deny and requires explicit live consent on prompt or unknown", async () => {
			const settings = Settings.isolated({
				"tools.approvalMode": "yolo",
				"tools.approval": { edit: "deny", bash: "deny", write: "prompt" },
			});
			const { session, setToolUIContext } = await kit.create({ settings, hasUI: true, toolNames });
			const confirm = (await requestHost(session))!.confirmNative!;
			const ui = createNoOpUIContext(() => false);
			let dialogs = 0;
			ui.confirm = async () => {
				dialogs++;
				return true;
			};
			setToolUIContext(ui, false);
			expect(await confirm(write, signal)).toBe(false);
			setToolUIContext(ui, true);
			for (const request of [edit, remove, execute]) expect(await confirm(request, signal)).toBe(false);
			expect(dialogs).toBe(0);
			expect(await confirm(write, signal)).toBe(true);
			expect(await confirm(other, signal)).toBe(true);
			expect(dialogs).toBe(2);
			const controller = new AbortController();
			const pending = confirm(write, controller.signal);
			controller.abort();
			expect(await pending).toBe(false);
			await session.dispose();
			expect(await confirm(read, signal)).toBe(false);
		});

		it("requires interactive consent for provider safety checks even with auto-approval", async () => {
			const session = await kit.start({ toolNames });
			const ui = createNoOpUIContext(() => false);
			let hasUI = false;
			let details = "";
			ui.confirm = async (_, message) => {
				details = message;
				return true;
			};
			const host = createAcpToolHost({
				getSession: () => session,
				getContext: () => ({
					sessionManager: session.sessionManager,
					modelRegistry: kit.modelRegistry,
					model: session.model,
					isIdle: () => !session.isStreaming,
					hasQueuedMessages: () => session.agent.hasQueuedMessages(),
					abort: () => void session.abort(),
					settings: session.settings,
					autoApprove: true,
					ui,
					hasUI,
					toolCall: {
						batchId: "batch",
						index: 0,
						total: 1,
						toolCalls: [{ id: toolCallId, name: "read" }],
						providerMetadata: {
							type: "computer",
							providerItemId: toolCallId,
							actions: [],
							pendingSafetyChecks: [{ id: "check", message: "Review this action" }],
						},
					},
				}),
				canPromptUser: true,
				sanitizeToolText: text => text,
			});
			expect(await host.confirmNative!(read, signal)).toBe(false);
			expect(await host.confirmNative!(fetchUrl, signal)).toBe(false);
			expect(details).toBe("");
			hasUI = true;
			expect(await host.confirmNative!(read, signal)).toBe(true);
			expect(details).toContain("Review this action");
			details = "";
			expect(await host.confirmNative!(fetchUrl, signal)).toBe(true);
			expect(details).toContain("Review this action");
			expect(details).toContain(url);
		});
	});

	it.each(["allow", "deny", "prompt"] as const)("enforces MCP policy %s in yolo", async policy => {
		const name = "mcp__fixture_ping";
		let invoked = 0;
		const { session, setToolUIContext } = await kit.create({
			hasUI: true,
			settings: Settings.isolated({
				"tools.approvalMode": "yolo",
				"tools.approval": policy === "allow" ? {} : { [name]: policy },
			}),
			mcpTools: [
				{
					name,
					label: "Ping",
					description: "Ping fixture",
					mcpServerName: "fixture",
					mcpToolName: "ping",
					parameters: type({ text: "string" }),
					async execute() {
						invoked++;
						return { content: [{ type: "text", text: "pong" }] };
					},
				},
			],
		});
		const host = (await requestHost(session))!;
		const { signal } = new AbortController();
		let dialogs = 0;
		const ui = createNoOpUIContext(() => false);
		ui.confirm = async () => {
			dialogs++;
			return false;
		};
		ui.select = async () => {
			dialogs++;
			return undefined;
		};
		setToolUIContext(ui, true);
		expect(await host.confirm("omp_mcp_list", { query: "fixture" }, signal)).toBe(true);
		const args = { name, arguments: { text: "hello" } };
		expect(await host.confirm("omp_mcp_call", args, signal)).toBe(policy !== "deny");
		if (policy !== "allow") {
			await expect(host.call("mcp_call", args, signal)).rejects.toThrow();
			expect(invoked).toBe(0);
			return;
		}
		for (const offset of [0, 10, 20]) {
			const unfiltered = await host.call("mcp_list", { offset }, signal);
			expect(unfiltered.isError).toBe(true);
			expect(JSON.stringify(unfiltered.content)).not.toContain(name);
		}
		const listed = await host.call("mcp_list", { query: "Fixture ping" }, signal);
		expect(JSON.stringify(listed.content)).toContain(name);
		for (const other of ["bash", "mcp__unknown_ping"]) {
			expect((await host.call("mcp_call", { name: other }, signal)).isError).toBe(true);
		}
		await expect(host.call("mcp_call", { name, arguments: {} }, signal)).rejects.toThrow();
		const result = await host.call("mcp_call", { name, arguments: { text: "hello" } }, signal);
		expect(JSON.stringify(result.content)).toContain("pong");
		expect(invoked).toBe(1);
		expect(dialogs).toBe(0);
	});

	it("honors read policies even in yolo without asking for unrelated operations", async () => {
		const { session, setToolUIContext } = await kit.create({
			hasUI: true,
			skills,
			settings: Settings.isolated({
				"tools.approvalMode": "yolo",
				"tools.approval": { omp_mcp_list: "deny", omp_skills_read: "prompt" },
			}),
		});
		const host = (await requestHost(session))!;
		const ui = createNoOpUIContext(() => false);
		let dialogs = 0;
		ui.confirm = async () => {
			dialogs++;
			return false;
		};
		setToolUIContext(ui, true);
		const { signal } = new AbortController();
		expect(await host.confirm("omp_skills_list", {}, signal)).toBe(true);
		expect(await host.confirm("omp_mcp_list", { query: "fixture" }, signal)).toBe(false);
		expect(dialogs).toBe(0);
		expect(await host.confirm("omp_skills_read", { name: "guide" }, signal)).toBe(false);
		expect(dialogs).toBe(1);
	});

	it("consults the live UI, limits untrusted text and ignores consent after cancellation", async () => {
		const { session, setToolUIContext } = await kit.create({ hasUI: true });
		const host = (await requestHost(session))!;
		const controller = new AbortController();
		const { signal } = controller;
		expect(await host.confirm("write", {}, signal)).toBe(false);
		const ui = createNoOpUIContext(() => false);
		let shown: string[] = [];
		ui.confirm = async (title, message, options) => {
			shown = [title, message];
			return options?.signal === signal;
		};
		setToolUIContext(ui, true);
		const unsafe = `\x1b[31m\n\u202e${"x".repeat(8000)}`;
		expect(await host.confirm(`write${unsafe}`, { path: unsafe }, signal)).toBe(true);
		expect(shown[0]).toContain("write");
		expect(shown[1]).toContain("path");
		expect(shown.join("")).not.toMatch(/[\p{Cc}\p{Cf}]/u);
		expect(shown[0].length).toBeLessThan(200);
		expect(shown[1].length).toBeLessThanOrEqual(4096);
		setToolUIContext(ui, false);
		expect(await host.confirm("write", {}, signal)).toBe(false);
		setToolUIContext({ ...ui, confirm: async () => Promise.reject(new Error("UI closed")) }, true);
		expect(await host.confirm("write", {}, signal)).toBe(false);
		setToolUIContext(ui, true);
		const pending = host.confirm("write", {}, signal);
		controller.abort();
		expect(await pending).toBe(false);
	});

	it("does not ask a UI for consent when interactive prompts are disabled", async () => {
		const { session, setToolUIContext } = await kit.create({ hasUI: true, interactivePrompts: false });
		let asked = false;
		const ui = createNoOpUIContext(() => false);
		ui.confirm = async () => (asked = true);
		setToolUIContext(ui, true);
		const host = (await requestHost(session))!;
		expect(await host.confirm("write", {}, new AbortController().signal)).toBe(false);
		expect(asked).toBe(false);
	});
});
