import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { streamAntigravityAcp } from "@oh-my-pi/pi-ai/providers/antigravity-acp";
import type { Model, ProviderSessionState, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ANTIGRAVITY_ACP_PATH_ENV } from "@oh-my-pi/pi-utils/antigravity";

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

async function replay(frames: Record<string, unknown>[]) {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-frames-"));
	const previous = {
		PI_CONFIG_DIR: process.env.PI_CONFIG_DIR,
		[ANTIGRAVITY_ACP_PATH_ENV]: process.env[ANTIGRAVITY_ACP_PATH_ENV],
	};
	const sessions = new Map<string, ProviderSessionState>();
	const results: ToolResultMessage[] = [];
	const starts: string[] = [];
	try {
		process.env.PI_CONFIG_DIR = cwd;
		process.env[ANTIGRAVITY_ACP_PATH_ENV] = path.join(import.meta.dir, "fixtures", "antigravity-acp-frames.ts");
		const stream = streamAntigravityAcp(
			model,
			{
				messages: [{ role: "user", content: JSON.stringify(frames), timestamp: Date.now() }],
			},
			{
				cwd,
				sessionId: "frames",
				providerSessionState: sessions,
				cursorOnToolResult(result) {
					results.push(result);
					return result;
				},
			},
		);
		for await (const event of stream) {
			if (event.type !== "toolcall_start") continue;
			const block = event.partial.content[event.contentIndex];
			if (block?.type === "toolCall") starts.push(block.name);
		}
		const message = await stream.result();
		expect(message.stopReason, message.errorMessage).toBe("stop");
		const calls = message.content.filter(block => block.type === "toolCall");
		expect(calls.map(call => call.name)).toEqual(starts);
		return { calls, results };
	} finally {
		for (const session of sessions.values()) session.close();
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await fs.rm(cwd, { recursive: true, force: true });
	}
}

const edit = { kind: "edit", rawInput: { path: "a.ts" } };
function approval(toolCallId: string) {
	return {
		...edit,
		toolCallId,
		status: "pending",
		content: [{ type: "diff", path: "a.ts", newText: toolCallId }],
	};
}

it("does not guess between approvals for one path, but still honors exact IDs and unique matches", async () => {
	const { calls, results } = await replay([
		approval("one"),
		approval("two"),
		{ ...edit, toolCallId: "ambiguous", status: "completed" },
		{ toolCallId: "two", status: "completed" },
		{ ...edit, toolCallId: "exec", status: "completed" },
		{ toolCallId: "one", status: "failed" },
		{ toolCallId: "one", status: "completed" },
	]);
	expect(calls.map(call => [call.id, call.arguments.newText])).toEqual([
		["ambiguous", undefined],
		["two", "two"],
		["exec", "one"],
	]);
	expect(results.map(result => result.toolCallId)).toEqual(["ambiguous", "two", "exec"]);
	expect(results[0].details).toBeUndefined();
});

it("removes denied and consumed approvals before the next edit of the same path", async () => {
	const { calls } = await replay([
		approval("denied"),
		{ toolCallId: "denied", status: "failed" },
		{ ...edit, toolCallId: "retry", status: "completed" },
		approval("approved"),
		{ toolCallId: "approved", status: "in_progress" },
		{ toolCallId: "approved", status: "completed" },
		{ ...edit, toolCallId: "later", status: "completed" },
	]);
	expect(calls.map(call => [call.id, call.arguments.newText])).toEqual([
		["retry", undefined],
		["approved", "approved"],
		["later", undefined],
	]);
});

it("pairs the latest diff with earlier input and separate ACP text content", async () => {
	const { calls, results } = await replay([
		{ ...edit, toolCallId: "late", status: "in_progress" },
		{ toolCallId: "late", content: [{ type: "diff", path: "a.ts", newText: "draft" }] },
		{
			toolCallId: "late",
			rawInput: { StartLine: 8 },
			content: [{ type: "diff", path: "a.ts", oldText: "x", newText: "final" }],
		},
		{ toolCallId: "late", content: [{ type: "content", content: { type: "text", text: "saved" } }] },
		{ toolCallId: "late", status: "completed", content: [] },
	]);
	expect(calls[0].arguments).toEqual({ path: "a.ts", oldText: "x", newText: "final" });
	expect(results[0]).toMatchObject({
		content: [{ type: "text", text: "saved" }],
		details: { path: "a.ts", op: "update", firstChangedLine: 8, diff: expect.stringContaining("final") },
	});
});

it("keeps the original renderer and earlier output through title updates and sparse terminal frames", async () => {
	const { calls, results } = await replay([
		{ toolCallId: "cmd", kind: "execute", status: "in_progress", rawInput: { command: "exit 2" } },
		{ toolCallId: "cmd", title: "Finishing", rawOutput: { combinedOutput: "bad input", exitCode: 2 } },
		{ toolCallId: "cmd", status: "failed" },
		{ toolCallId: "cmd", title: "Duplicate", status: "completed" },
		{ toolCallId: "custom", kind: "other", title: "Analyze", status: "in_progress" },
		{ toolCallId: "custom", title: "Finished analysis", status: "completed" },
		{ toolCallId: "bare", kind: "read", status: "failed" },
	]);
	expect(calls.map(call => call.name)).toEqual(["bash", "analyze", "read"]);
	expect(results.map(result => result.toolName)).toEqual(["bash", "analyze", "read"]);
	expect(results[0]).toMatchObject({
		isError: true,
		content: [{ type: "text", text: "bad input" }],
		details: { exitCode: 2 },
	});
	expect(results[2]).toMatchObject({ isError: true, content: [{ type: "text", text: "failed" }] });
});

it("mirrors a native URL read without treating its approval echo or short label as the page", async () => {
	const url = "https://example.com/";
	const content = [{ type: "content", content: { type: "text", text: url } }];
	const { calls, results } = await replay([
		{ toolCallId: "url", kind: "fetch", status: "pending", rawInput: { Url: url }, content },
		{
			toolCallId: "url",
			kind: "fetch",
			status: "in_progress",
			rawInput: { url, title: "", summary: "", content_path: "" },
			content,
		},
		{ toolCallId: "url", status: "completed", rawOutput: "Read example.com URL" },
		{ toolCallId: "search", kind: "fetch", status: "completed", rawInput: { query: "example" }, rawOutput: "found" },
	]);
	expect(calls.map(call => call.name)).toEqual(["read", "web_search"]);
	expect(calls[0].arguments).toEqual({ path: url });
	expect(results[0]).toMatchObject({ toolName: "read", toolCallId: "url", isError: false });
	const block = results[0].content[0];
	if (block.type !== "text") throw new Error("Missing URL result");
	expect(block.text.split(url)).toHaveLength(2);
	expect(block.text).toContain("Read example.com URL");
	expect(block.text).toContain("page body");
});

it("keeps URL metadata and page text across a sparse completion and preserves failures", async () => {
	const url = "https://example.com/";
	const { results } = await replay([
		{ toolCallId: "a", kind: "fetch", status: "in_progress", rawInput: { Url: url } },
		{
			toolCallId: "a",
			rawInput: { title: "Example Domain", content_path: "content.md" },
			content: [{ type: "content", content: { type: "text", text: "Document text" } }],
		},
		{ toolCallId: "a", status: "completed", rawOutput: "Read URL content" },
		{ toolCallId: "b", kind: "fetch", rawInput: { url }, status: "failed", rawOutput: "Connection refused" },
	]);
	const text = JSON.stringify(results[0].content);
	for (const value of ["Example Domain", "content.md", "Document text"]) expect(text).toContain(value);
	expect(text).not.toContain("did not expose");
	expect(results[1].isError).toBe(true);
	expect(JSON.stringify(results[1].content)).toContain("Connection refused");
});
