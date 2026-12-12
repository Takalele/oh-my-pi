import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { AcpToolHost } from "@oh-my-pi/pi-ai/types";
import { createNoOpUIContext } from "../src/extensibility/extensions/noop-ui-context";
import type { AgentSession } from "../src/session/agent-session";
import { initTheme } from "../src/ui/theme/service";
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

	it("only dispatches selected MCP tools and refuses builtin names and malformed inputs", async () => {
		const name = "mcp__fixture_ping";
		let invoked = 0;
		const session = await kit.start({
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
		const listed = await host.call("mcp_list", { query: "fixture" }, signal);
		expect(JSON.stringify(listed.content)).toContain(name);
		for (const other of ["bash", "mcp__unknown_ping"]) {
			expect((await host.call("mcp_call", { name: other }, signal)).isError).toBe(true);
		}
		await expect(host.call("mcp_call", { name, arguments: {} }, signal)).rejects.toThrow();
		const result = await host.call("mcp_call", { name, arguments: { text: "hello" } }, signal);
		expect(JSON.stringify(result.content)).toContain("pong");
		expect(invoked).toBe(1);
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
