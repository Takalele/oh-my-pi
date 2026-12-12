import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import { ClaudeSessionStore } from "../src/session/claude-session-store";
import { CodexSessionStore } from "../src/session/codex-session-store";
import { foreignSessionListings, persistForeignSession } from "../src/session/foreign-session-import";
import type { ForeignSessionInfo } from "../src/session/foreign-session-store";
import { buildSessionContext } from "../src/session/session-context";
import { SessionManager } from "../src/session/session-manager";
import { FileSessionStorage } from "../src/session/session-storage";
import { getLatestTodoPhasesFromEntries } from "../src/tools/todo";

let tempRoot: string;
let claudeRoot: string;
let originalClaudeConfigDir: string | undefined;

beforeEach(async () => {
	tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-foreign-sessions-"));
	claudeRoot = path.join(tempRoot, ".claude");
	originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
	delete process.env.CLAUDE_CONFIG_DIR;
});

afterEach(async () => {
	vi.restoreAllMocks();
	if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
	else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
	await fs.rm(tempRoot, { recursive: true, force: true });
});

async function writeJsonl(filePath: string, records: Record<string, unknown>[]): Promise<string> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await Bun.write(filePath, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
	return filePath;
}

// Claude Code's project-dir encoding: every non-alphanumeric character becomes `-`.
const encodeProjectDir = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");
const claudeSessionPath = (cwd: string, id: string, root = claudeRoot, projects = "projects") =>
	path.join(root, projects, encodeProjectDir(cwd), `${id}.jsonl`);
const claudeUser = (content: unknown, extra: Record<string, unknown> = {}) => ({
	type: "user",
	uuid: "u",
	parentUuid: null,
	timestamp: "2026-01-01T00:00:00.000Z",
	message: { content },
	...extra,
});
const indexEntry = (sessionId: string, project: string, display = ".") => ({
	sessionId,
	timestamp: 1_767_225_600_000,
	display,
	project,
});
const assistantOf = (manager: SessionManager) => {
	const entry = manager.getEntries().find(e => e.type === "message" && e.message.role === "assistant");
	if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("Missing imported assistant");
	return entry.message;
};

const toolResults = (manager: SessionManager) =>
	manager
		.getEntries()
		.flatMap(entry => (entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []));
const assistants = (manager: SessionManager) =>
	manager
		.getEntries()
		.flatMap(entry => (entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []));
const toolCalls = (messages: AssistantMessage[]) =>
	messages.flatMap(message => message.content.filter((block): block is ToolCall => block.type === "toolCall"));

async function createClaudeFixture() {
	const cwd = path.join(tempRoot, "project-with-hyphen");
	const id = "11111111-1111-4111-8111-111111111111";
	await writeJsonl(path.join(claudeRoot, "history.jsonl"), [
		indexEntry(id, cwd, "First prompt"),
		{ ...indexEntry(id, cwd, "Second prompt"), timestamp: 1_767_225_603_000 },
	]);
	await writeJsonl(claudeSessionPath(cwd, id), [
		claudeUser("First prompt", { uuid: "claude-user", cwd }),
		{
			type: "assistant",
			uuid: "claude-assistant",
			parentUuid: "claude-user",
			timestamp: "2026-01-01T00:00:01.000Z",
			message: {
				id: "msg_claude",
				model: "claude-sonnet-4-5",
				stop_reason: "tool_use",
				usage: { input_tokens: 10, output_tokens: 5 },
				content: [
					{ type: "thinking", thinking: "Inspect the file", signature: "sig" },
					{ type: "text", text: "I will inspect it." },
					{ type: "tool_use", id: "tool-claude", name: "read", input: { path: "file.ts" } },
				],
			},
		},
		claudeUser(
			[
				{ type: "text", text: "Preserve this before the result." },
				{ type: "tool_result", tool_use_id: "tool-claude", content: "file contents" },
				{ type: "text", text: "Preserve this after the result." },
			],
			{ uuid: "claude-result", parentUuid: "claude-assistant", timestamp: "2026-01-01T00:00:02.000Z" },
		),
		{ type: "custom-title", customTitle: "Imported Claude", timestamp: "2026-01-01T00:00:03.000Z" },
	]);
	const store = new ClaudeSessionStore(claudeRoot);
	const info = (await store.list())[0];
	if (!info) throw new Error("Claude fixture was not listed");
	return { info, store };
}

async function loadClaudeModelHistory(models: string[]): Promise<SessionManager> {
	const file = await writeJsonl(path.join(tempRoot, "claude-model-history.jsonl"), [
		claudeUser("hello"),
		...models.map((model, index) => ({
			type: "assistant",
			uuid: `a${index}`,
			parentUuid: index === 0 ? "u" : `a${index - 1}`,
			timestamp: "2026-01-01T00:00:01.000Z",
			isApiErrorMessage: model === "<synthetic>",
			message: {
				model,
				content: [{ type: "text", text: model === "<synthetic>" ? "API Error: fixture" : "hello" }],
			},
		})),
	]);
	return new ClaudeSessionStore(tempRoot).load({
		source: "claude",
		id: "fixture",
		path: file,
		cwd: tempRoot,
		created: new Date(),
		modified: new Date(),
	});
}

describe("ClaudeSessionStore", () => {
	it("imports a ! command and its streams as one native bash execution on the branch that ran it", async () => {
		const file = await writeJsonl(path.join(tempRoot, "shell.jsonl"), [
			claudeUser([
				{ type: "text", text: "Compare this output" },
				{ type: "text", text: "<bash-input> printf '<a>&b\\n'</bash-input>" },
			]),
			{ type: "attachment", uuid: "attachment", parentUuid: "u" },
			claudeUser("<bash-stdout><a>&b\n</bash-stdout><bash-stderr>warning\n</bash-stderr>", {
				uuid: "out",
				parentUuid: "attachment",
			}),
			claudeUser("Explain <bash-input> here, don't run it.", { uuid: "follow", parentUuid: "out" }),
			claudeUser("Branched before completion", { uuid: "fork", parentUuid: "u" }),
			claudeUser("<bash-stdout>orphaned output</bash-stdout>", { uuid: "orphan", parentUuid: "fork" }),
			claudeUser("<bash-stderr>Command failed: missing executable</bash-stderr>", { uuid: "err", parentUuid: "u" }),
			claudeUser("[Request interrupted by user]", { uuid: "cancel", parentUuid: "u" }),
			claudeUser("<bash-input>true</bash-input>", { uuid: "silent", parentUuid: "cancel" }),
			claudeUser("<bash-stdout></bash-stdout><bash-stderr></bash-stderr>", { uuid: "empty", parentUuid: "silent" }),
		]);
		const manager = await new ClaudeSessionStore(tempRoot).load({
			source: "claude",
			id: "shell",
			path: file,
			cwd: tempRoot,
			created: new Date(),
			modified: new Date(),
		});
		const entries = manager.getEntries();
		const runs = entries.flatMap(entry =>
			entry.type === "message" && entry.message.role === "bashExecution" ? [entry.message] : [],
		);
		expect(runs.map(run => [run.command, run.output, run.cancelled, run.exitCode])).toEqual([
			[" printf '<a>&b\\n'", "", false, undefined],
			[" printf '<a>&b\\n'", "<a>&b\nwarning\n", false, undefined],
			[" printf '<a>&b\\n'", "Command failed: missing executable", false, undefined],
			[" printf '<a>&b\\n'", "", true, undefined],
			["true", "", false, undefined],
		]);
		const follow = entries.find(
			entry =>
				entry.type === "message" && entry.message.role === "user" && typeof entry.message.content === "string",
		);
		if (!follow) throw new Error("Missing follow-up prompt");
		expect(buildSessionContext(entries, follow.id).messages).toMatchObject([
			{ role: "user", content: [{ type: "text", text: "Compare this output" }] },
			{ role: "bashExecution", output: "<a>&b\nwarning\n" },
			{ role: "user", content: "Explain <bash-input> here, don't run it." },
		]);
		const orphan = entries.find(entry => entry.type === "custom_message" && entry.customType === "claude-context");
		if (!orphan) throw new Error("Missing orphaned output");
		expect(buildSessionContext(entries, orphan.id).messages).toMatchObject([
			{ role: "user" },
			{ role: "bashExecution", output: "" },
			{ role: "user", content: "Branched before completion" },
			{
				role: "custom",
				display: false,
				content: [{ type: "text", text: "<bash-stdout>orphaned output</bash-stdout>" }],
			},
		]);
		expect(manager.buildSessionContext().messages.map(message => message.role)).toEqual([
			"user",
			"bashExecution",
			"bashExecution",
		]);
	});

	it("hides what Claude Code added to user turns, which the model keeps, and shows commands run with arguments", async () => {
		const file = await writeJsonl(path.join(tempRoot, "claude-harness.jsonl"), [
			claudeUser(
				"<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>",
				{ uuid: "c1" },
			),
			claudeUser("<local-command-stdout>Set model to opus</local-command-stdout>", { uuid: "c2", parentUuid: "c1" }),
			claudeUser(
				"<command-message>notion</command-message>\n<command-name>/notion</command-name>\n<command-args>draft notes</command-args>",
				{ uuid: "c3", parentUuid: "c2" },
			),
			claudeUser([{ type: "text", text: "Base directory for this skill: /skills/notion" }], {
				uuid: "c4",
				parentUuid: "c3",
				isMeta: true,
			}),
			claudeUser(
				[
					{ type: "text", text: "<ide_opened_file>The user opened a.ts in the IDE.</ide_opened_file>" },
					{ type: "text", text: "fix the bug" },
				],
				{ uuid: "c5", parentUuid: "c4" },
			),
			claudeUser("<task-notification>\n<task-id>t1</task-id>\n<status>completed</status>\n</task-notification>", {
				uuid: "c6",
				parentUuid: "c5",
			}),
			claudeUser("why does this prompt quote <system-reminder> tags?", { uuid: "c7", parentUuid: "c6" }),
		]);
		const manager = await new ClaudeSessionStore(tempRoot).load({
			source: "claude",
			id: "harness",
			path: file,
			cwd: tempRoot,
			created: new Date(),
			modified: new Date(),
		});

		const prompts = manager
			.getEntries()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : []));
		expect(prompts).toEqual([
			"/notion draft notes",
			[{ type: "text", text: "fix the bug" }],
			"why does this prompt quote <system-reminder> tags?",
		]);
		const hidden = manager.getEntries().flatMap(entry => (entry.type === "custom_message" ? [entry] : []));
		// The /model record, its output, the expanded skill, the IDE note and the task notification.
		expect(hidden.map(entry => [entry.customType, entry.display])).toEqual(Array(5).fill(["claude-context", false]));
		const context = JSON.stringify(buildSessionContext(manager.getEntries()).messages);
		expect(context).toContain("Base directory for this skill");
		expect(context).toContain("<task-notification>");
	});

	it("uses current history metadata and converts linked messages in memory", async () => {
		const { info, store } = await createClaudeFixture();
		expect(info).toMatchObject({
			firstMessage: "First prompt",
			messageCount: 2,
			cwd: path.join(tempRoot, "project-with-hyphen"),
		});
		const manager = await store.load(info);
		expect(manager.getSessionFile()).toBeUndefined();
		expect(manager.getSessionName()).toBe("Imported Claude");
		const entries = manager.getEntries();
		const messages = entries.flatMap(entry => (entry.type === "message" ? [entry] : []));
		expect(messages.map(entry => entry.message.role)).toEqual(["user", "assistant", "user", "toolResult", "user"]);
		expect(messages[0]?.timestamp).toBe("2026-01-01T00:00:00.000Z");
		expect(assistantOf(manager).content.find(block => block.type === "toolCall")).toMatchObject({
			id: "tool-claude",
			name: "read",
			arguments: { path: "file.ts" },
		});
		// Text around a tool result survives as separate user turns.
		expect(messages[2]?.message).toMatchObject({
			content: [{ type: "text", text: "Preserve this before the result." }],
		});
		expect(messages[3]?.message).toMatchObject({ toolCallId: "tool-claude" });
		expect(messages[4]?.message).toMatchObject({
			content: [{ type: "text", text: "Preserve this after the result." }],
		});
		expect(entries.some(e => e.type === "model_change" && e.model === "anthropic/claude-sonnet-4-5")).toBe(true);
	});

	it("lists and imports the /rename title sidecar over the transcript's older title", async () => {
		const { info, store } = await createClaudeFixture();
		await Bun.write(
			path.join(path.dirname(info.path), info.id, "custom-title.json"),
			JSON.stringify({ customTitle: "Renamed session" }),
		);
		const listed = (await store.list()).find(item => item.id === info.id)!;
		expect(listed).toMatchObject({ title: "Renamed session", firstMessage: "First prompt" });
		const manager = await store.load(listed);
		expect(manager.getSessionName()).toBe("Renamed session");
		expect(manager.titleSource).toBe("user");
	});

	it("resolves a listed session's cwd from the history index, the transcript, then the encoded directory", async () => {
		const unindexed = path.join(tempRoot, "my-project.dir");
		const late = path.join(tempRoot, "late-project.dir");
		const indexed = path.join(tempRoot, "indexed-project");
		await writeJsonl(path.join(claudeRoot, "history.jsonl"), [indexEntry("indexed", indexed)]);
		// No history entry, and a directory name whose "-" separators are ambiguous.
		await writeJsonl(claudeSessionPath(unindexed, "unindexed"), [
			{ type: "file-history-snapshot", timestamp: "2026-01-01T00:00:00.000Z" },
			claudeUser(".", { cwd: unindexed }),
		]);
		// Discovery is bounded to the transcript prefix before the encoded fallback.
		await writeJsonl(claudeSessionPath(late, "late"), [
			{ type: "file-history-snapshot", snapshot: "x".repeat(128 * 1024) },
			{ type: "user", cwd: late, message: { content: "." } },
		]);
		await writeJsonl(claudeSessionPath(indexed, "indexed"), [
			claudeUser(".", { cwd: path.join(tempRoot, "somewhere-else") }),
		]);

		const cwds = Object.fromEntries(
			(await new ClaudeSessionStore(claudeRoot).list()).map(info => [info.id, info.cwd]),
		);
		const encoded = encodeProjectDir(late);
		// The encoded fallback only round-trips POSIX-absolute names; a Windows drive prefix is returned verbatim.
		expect(cwds).toEqual({
			unindexed,
			late: process.platform === "win32" ? encoded : encoded.replaceAll("-", path.sep),
			indexed,
		});
	});

	it("imports an API error as a failed turn", async () => {
		const cwd = path.join(tempRoot, "overloaded");
		const id = "22222222-2222-4222-8222-222222222222";
		await writeJsonl(path.join(claudeRoot, "history.jsonl"), [indexEntry(id, cwd)]);
		await writeJsonl(claudeSessionPath(cwd, id), [
			claudeUser(".", { cwd }),
			{
				type: "assistant",
				uuid: "a",
				parentUuid: "u",
				timestamp: "2026-01-01T00:00:01.000Z",
				isApiErrorMessage: true,
				apiErrorStatus: 529,
				error: "server_error",
				// Claude Code stamps a completed stop_reason even though nothing was answered.
				message: {
					id: "msg_err",
					model: "claude-sonnet-4-5",
					stop_reason: "stop_sequence",
					content: [{ type: "text", text: "API Error: 529 Overloaded." }],
				},
			},
		]);
		const store = new ClaudeSessionStore(claudeRoot);
		const assistant = assistantOf(await store.load((await store.list())[0]!));
		expect([assistant.stopReason, assistant.errorStatus]).toEqual(["error", 529]);
	});

	it("selects the last real model and ignores synthetic error turns", async () => {
		const mixed = await loadClaudeModelHistory(["claude-sonnet-4-5", "<synthetic>"]);
		expect(mixed.buildSessionContext().models.default).toBe("anthropic/claude-sonnet-4-5");
		const syntheticOnly = await loadClaudeModelHistory(["<synthetic>"]);
		expect(syntheticOnly.buildSessionContext().models.default).toBeUndefined();
		expect(assistantOf(syntheticOnly)).toMatchObject({ model: "<synthetic>", stopReason: "error" });
	});

	it("recognizes legacy history keys and .projects storage", async () => {
		const cwd = path.join(tempRoot, "legacy");
		const id = "22222222-2222-4222-8222-222222222222";
		await writeJsonl(path.join(claudeRoot, "history.jsonl"), [
			{ session_id: id, ts: 1_735_689_600_000, text: "Legacy prompt" },
		]);
		await writeJsonl(claudeSessionPath(cwd, id, claudeRoot, ".projects"), [
			claudeUser("Legacy prompt", { cwd, timestamp: "2025-01-01T00:00:00.000Z" }),
		]);
		const sessions = await new ClaudeSessionStore(claudeRoot).list();
		expect(sessions).toHaveLength(1);
		expect(sessions[0]?.firstMessage).toBe("Legacy prompt");
		expect(sessions[0]?.created.toISOString()).toBe("2025-01-01T00:00:00.000Z");
	});

	it.each(["project-with-hyphen", "my_project.v2"])(
		"defaults to CLAUDE_CONFIG_DIR and maps %s to its registered project path",
		async name => {
			const root = path.join(tempRoot, "relocated-claude");
			const nativeCwd = path.join(tempRoot, name);
			const cwd = process.platform === "win32" ? nativeCwd.replaceAll("\\", "/") : nativeCwd;
			process.env.CLAUDE_CONFIG_DIR = root;
			await Bun.write(path.join(root, ".claude.json"), JSON.stringify({ projects: { [cwd]: {} } }));
			const sessionPath = await writeJsonl(claudeSessionPath(cwd, "relocated", root), [claudeUser("Relocated")]);
			const sessions = await new ClaudeSessionStore().list();
			expect(sessions).toHaveLength(1);
			expect(sessions[0]).toMatchObject({ cwd, path: sessionPath });
		},
	);
});

describe("CodexSessionStore", () => {
	it("lists current indexed sessions without opening rollout files", async () => {
		const root = path.join(tempRoot, ".codex");
		await fs.mkdir(root, { recursive: true });
		const database = new Database(path.join(root, "state_5.sqlite"));
		try {
			database.run(
				"CREATE TABLE threads (id TEXT, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, cwd TEXT, title TEXT, first_user_message TEXT)",
			);
			database.run("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)", [
				"33333333-3333-4333-8333-333333333333",
				"sessions/missing.jsonl",
				1_767_225_600,
				1_767_225_660,
				path.join(tempRoot, "codex-project"),
				"Indexed Codex",
				"Indexed prompt",
			]);
		} finally {
			database.close();
		}
		const sessions = await new CodexSessionStore(root).list();
		expect(sessions).toHaveLength(1);
		expect(sessions[0]).toMatchObject({
			id: "33333333-3333-4333-8333-333333333333",
			title: "Indexed Codex",
			firstMessage: "Indexed prompt",
		});
		expect(sessions[0]?.modified.toISOString()).toBe("2026-01-01T00:01:00.000Z");
	});

	it("lists and converts legacy rollouts with complete tool linkage", async () => {
		const root = path.join(tempRoot, ".codex");
		const id = "44444444-4444-4444-8444-444444444444";
		await writeJsonl(path.join(root, "session_index.jsonl"), [
			{ id, thread_name: "Legacy Codex", updated_at: "2025-01-01T00:00:12.000Z" },
		]);
		const replacementHistory = [
			{ type: "message", role: "user", content: [{ type: "input_text", text: "Retained context" }] },
			{ type: "compaction", encrypted_content: "encrypted-compaction" },
		];
		const records: Array<[string, Record<string, unknown>]> = [
			["session_meta", { id, cwd: path.join(tempRoot, "codex-project") }],
			["turn_context", { model: "gpt-5.3-codex" }],
			["response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Inspect" }] }],
			["response_item", { type: "reasoning", summary: [{ type: "summary_text", text: "Plan" }] }],
			[
				"response_item",
				{ type: "function_call", call_id: "call-codex", name: "read", arguments: '{"path":"file.ts"}' },
			],
			["response_item", { type: "function_call_output", call_id: "call-codex", output: "file contents" }],
			["compacted", { message: "", replacement_history: replacementHistory }],
			["turn_context", { model: "gpt-5.3-codex" }],
			["response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] }],
			["event_msg", { type: "web_search_end", call_id: "call-web", query: "docs", action: { query: "docs" } }],
			["response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done" }] }],
			["event_msg", { type: "thread_name_updated", thread_name: "Imported Codex" }],
		];
		await writeJsonl(
			path.join(root, ".sessions", "2025", "01", "01", `rollout-${id}.jsonl`),
			records.map(([type, payload], second) => ({
				type,
				timestamp: `2025-01-01T00:00:${String(second).padStart(2, "0")}.000Z`,
				payload,
			})),
		);
		const store = new CodexSessionStore(root);
		const info = (await store.list())[0]!;
		const manager = await store.load(info);

		expect(info.title).toBe("Legacy Codex");
		expect(manager.getSessionFile()).toBeUndefined();
		expect(manager.getSessionName()).toBe("Imported Codex");
		const entries = manager.getEntries();
		expect(entries.some(e => e.type === "model_change" && e.model === "openai-codex/gpt-5.3-codex")).toBe(true);
		const compaction = entries.find(entry => entry.type === "compaction");
		if (compaction?.type !== "compaction") throw new Error("Missing imported Codex compaction");
		expect(compaction.firstKeptEntryId).toBe(compaction.id);
		expect(compaction.preserveData).toEqual({
			openaiRemoteCompaction: {
				provider: "openai-codex",
				replacementHistory,
				compactionItem: replacementHistory[1],
			},
		});
		const active = buildSessionContext(entries).messages;
		expect(active.map(message => message.role)).toEqual([
			"compactionSummary",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(active[0]).toMatchObject({
			providerPayload: { type: "openaiResponsesHistory", provider: "openai-codex", items: replacementHistory },
		});
		expect(active[1]).toMatchObject({ role: "user", content: [{ type: "text", text: "Continue" }] });
		const transcript = buildSessionContext(entries, undefined, undefined, { transcript: true }).messages;
		expect(transcript.map(message => message.role)).toEqual([
			"user",
			"assistant",
			"assistant",
			"toolResult",
			"compactionSummary",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(transcript[0]).toMatchObject({ role: "user", content: [{ type: "text", text: "Inspect" }] });
		const messages = entries.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
		const callIds = messages.flatMap(message =>
			message.role === "assistant" ? message.content.flatMap(b => (b.type === "toolCall" ? [b.id] : [])) : [],
		);
		const resultIds = messages.flatMap(message => (message.role === "toolResult" ? [message.toolCallId] : []));
		expect(callIds.toSorted()).toEqual(["call-codex", "call-web"]);
		expect(resultIds.toSorted()).toEqual(["call-codex", "call-web"]);
	});
});

it("lists and imports zstd-compressed Codex rollouts, also by the plain name Codex's index keeps", async () => {
	const root = path.join(tempRoot, ".codex");
	const id = "55555555-5555-4555-8555-555555555555";
	const rollout = path.join(root, "sessions", "2026", "10", "29", `rollout-2026-10-29T21-06-02-${id}.jsonl`);
	const records = [
		{ timestamp: "2026-10-29T21:06:02.000Z", type: "session_meta", payload: { id, cwd: path.join(tempRoot, "zst") } },
		{
			timestamp: "2026-10-29T21:06:03.000Z",
			type: "response_item",
			payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Compressed prompt" }] },
		},
	];
	await fs.mkdir(path.dirname(rollout), { recursive: true });
	await Bun.write(
		`${rollout}.zst`,
		Bun.zstdCompressSync(`${records.map(record => JSON.stringify(record)).join("\n")}\n`),
	);

	const store = new CodexSessionStore(root);
	const [info] = await store.list();
	expect(info).toMatchObject({ id, path: `${rollout}.zst` });
	for (const file of [info!.path, rollout]) {
		const manager = await store.load({ ...info!, path: file });
		expect(manager.getEntries()).toContainEqual(
			expect.objectContaining({
				message: expect.objectContaining({ role: "user", content: [{ type: "text", text: "Compressed prompt" }] }),
			}),
		);
	}
});

it("persists a foreign session with a fresh OMP identity and source provenance", async () => {
	const { info, store } = await createClaudeFixture();
	const sessionDir = path.join(tempRoot, "omp-sessions");
	const persisted = await persistForeignSession(store, info, { sessionDir, suppressBreadcrumb: true });
	const sessionFile = persisted.getSessionFile()!;
	await persisted.close();
	const reopened = await SessionManager.open(sessionFile, sessionDir, new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	try {
		expect(reopened.getSessionId()).not.toBe(info.id);
		expect(reopened.getSessionName()).toBe("Imported Claude");
		expect(
			reopened.getEntries().find(entry => entry.type === "custom" && entry.customType === "foreign_session_import"),
		).toMatchObject({ data: { source: "claude", sourceId: info.id, sourcePath: info.path, sourceCwd: info.cwd } });
	} finally {
		await reopened.close();
	}
});

it("imports an exact Claude file into the requested worktree even when the original checkout exists", async () => {
	const { info, store } = await createClaudeFixture();
	const worktree = path.join(tempRoot, "selected worktree");
	const sessions = path.join(tempRoot, "omp-sessions");
	await fs.mkdir(info.cwd);
	await fs.mkdir(worktree);
	const before = await fs.readFile(info.path, "utf8");
	const imported = await store.importTranscript(info.path, worktree, {
		sessionDir: sessions,
		suppressBreadcrumb: true,
	});
	const file = imported.getSessionFile()!;
	await imported.close();
	const reopened = await SessionManager.open(file, sessions, new FileSessionStorage(), { suppressBreadcrumb: true });
	try {
		expect(reopened.getRecordedCwd()).toBe(worktree);
		expect(
			reopened.getEntries().find(entry => entry.type === "custom" && entry.customType === "foreign_session_import"),
		).toMatchObject({ data: { sourceCwd: info.cwd } });
		expect(reopened.getEntries()).toContainEqual(
			expect.objectContaining({ type: "message", message: expect.objectContaining({ content: "First prompt" }) }),
		);
		expect(await fs.readFile(info.path, "utf8")).toBe(before);
	} finally {
		await reopened.close();
	}
	await expect(store.importTranscript(info.path, path.join(tempRoot, "missing"))).rejects.toThrow(
		"Working directory is missing or cannot be entered",
	);
	const unrelated = await writeJsonl(path.join(tempRoot, "unrelated.jsonl"), [{ type: "metadata" }]);
	await expect(store.importTranscript(unrelated, worktree, { sessionDir: sessions })).rejects.toThrow(
		"No conversation messages",
	);
});

it("rejects a directory named like a Claude transcript", async () => {
	const directory = path.join(tempRoot, "directory.jsonl");
	await fs.mkdir(directory);
	await expect(new ClaudeSessionStore(claudeRoot).importTranscript(directory, tempRoot)).rejects.toThrow(
		"Expected a regular file",
	);
});

it("does not claim the destination was Claude's source when the transcript records no directory", async () => {
	const file = await writeJsonl(path.join(tempRoot, "claude.jsonl"), [claudeUser("Continue here")]);
	const sessions = path.join(tempRoot, "omp-sessions");
	const imported = await new ClaudeSessionStore(claudeRoot).importTranscript(file, tempRoot, {
		sessionDir: sessions,
		suppressBreadcrumb: true,
	});
	const sessionFile = imported.getSessionFile()!;
	await imported.close();
	const reopened = await SessionManager.open(sessionFile, sessions, new FileSessionStorage(), {
		suppressBreadcrumb: true,
	});
	try {
		const provenance = reopened
			.getEntries()
			.find(entry => entry.type === "custom" && entry.customType === "foreign_session_import");
		expect(provenance).toMatchObject({ data: { sourcePath: file } });
		expect(provenance).not.toHaveProperty("data.sourceCwd");
	} finally {
		await reopened.close();
	}
});

describe("imported tool calls", () => {
	it("turns Claude's tools into omp's, with exit codes, read lines, edit diffs and the todo list", async () => {
		const file = await writeJsonl(path.join(tempRoot, "claude-tools.jsonl"), [
			claudeUser("go", { uuid: "u0" }),
			{
				type: "assistant",
				uuid: "a1",
				parentUuid: "u0",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: {
					model: "claude-sonnet-4-5",
					stop_reason: "tool_use",
					content: [
						{
							type: "tool_use",
							id: "bash",
							name: "Bash",
							input: { command: "make", description: "Build", timeout: 120_000 },
						},
						{ type: "tool_use", id: "read", name: "Read", input: { file_path: "/w/a.ts", offset: 3, limit: 2 } },
						{
							type: "tool_use",
							id: "edit",
							name: "Edit",
							input: { file_path: "/w/a.ts", old_string: "beta", new_string: "gamma" },
						},
						{
							type: "tool_use",
							id: "todo",
							name: "TodoWrite",
							input: {
								todos: [
									{ content: "Build", status: "completed", activeForm: "Building" },
									{ content: "Ship", status: "in_progress", activeForm: "Shipping" },
								],
							},
						},
						{ type: "tool_use", id: "mcp", name: "mcp__github__create_issue", input: { title: "x" } },
						{ type: "tool_use", id: "plan", name: "ExitPlanMode", input: { plan: "p" } },
					],
				},
			},
			claudeUser([{ type: "tool_result", tool_use_id: "bash", is_error: true, content: "Exit code 2\nno rule" }], {
				uuid: "r1",
				parentUuid: "a1",
			}),
			claudeUser(
				[
					{
						type: "tool_result",
						tool_use_id: "read",
						content: "3\talpha\n4\tbeta\n\n<system-reminder>\nharness note\n</system-reminder>",
					},
				],
				{ uuid: "r2", parentUuid: "r1" },
			),
			claudeUser([{ type: "tool_result", tool_use_id: "edit", content: "The file /w/a.ts has been updated." }], {
				uuid: "r3",
				parentUuid: "r2",
				toolUseResult: {
					filePath: "/w/a.ts",
					structuredPatch: [
						{ oldStart: 3, oldLines: 2, newStart: 3, newLines: 2, lines: [" alpha", "-beta", "+gamma"] },
					],
				},
			}),
			claudeUser([{ type: "tool_result", tool_use_id: "todo", content: "Todos have been modified." }], {
				uuid: "r4",
				parentUuid: "r3",
			}),
			claudeUser([{ type: "tool_result", tool_use_id: "mcp", content: "created" }], {
				uuid: "r5",
				parentUuid: "r4",
			}),
			claudeUser([{ type: "tool_result", tool_use_id: "plan", content: "approved" }], {
				uuid: "r6",
				parentUuid: "r5",
			}),
		]);
		const manager = await new ClaudeSessionStore(tempRoot).load({
			source: "claude",
			id: "tools",
			path: file,
			cwd: tempRoot,
			created: new Date(),
			modified: new Date(),
		});

		expect(toolCalls(assistants(manager)).map(call => [call.name, call.arguments])).toEqual([
			["bash", { i: "Build", command: "make", timeout: 120 }],
			["read", { path: "/w/a.ts:3-4" }],
			["edit", { path: "/w/a.ts", old_string: "beta", new_string: "gamma" }],
			["todo", { op: "init", list: [{ phase: "Tasks", items: ["Build", "Ship"] }] }],
			["mcp__github_create_issue", { title: "x" }],
			// No omp counterpart: the call stays Claude's.
			["ExitPlanMode", { plan: "p" }],
		]);
		const [bash, read, edit, , mcp, plan] = toolResults(manager);
		expect(bash).toMatchObject({
			toolName: "bash",
			isError: true,
			content: [{ type: "text", text: "no rule\n\n[exit code 2]" }],
			details: { exitCode: 2, timeoutSeconds: 120 },
		});
		// Claude's `N\t` prefixes and harness note give way to omp's numbering.
		expect(read).toMatchObject({
			content: [{ type: "text", text: "3:alpha\n4:beta" }],
			details: { displayContent: { text: "alpha\nbeta", startLine: 3 } },
		});
		expect(edit).toMatchObject({
			details: { path: "/w/a.ts", diff: " 3|alpha\n-4|beta\n+4|gamma", firstChangedLine: 4 },
		});
		expect(mcp?.toolName).toBe("mcp__github_create_issue");
		expect(plan).toMatchObject({ toolName: "ExitPlanMode", content: [{ type: "text", text: "approved" }] });
		// Resuming the import resumes Claude's todo list where it stood.
		expect(getLatestTodoPhasesFromEntries(manager.getEntries())).toEqual([
			{
				name: "Tasks",
				tasks: [
					{ content: "Build", status: "completed" },
					{ content: "Ship", status: "in_progress" },
				],
			},
		]);
	});

	it("turns Codex shells, patches and plans into omp's bash, edit and todo", async () => {
		const cwd = path.join(tempRoot, "codex-tools");
		const records: Array<[string, Record<string, unknown>]> = [
			["session_meta", { id: "codex-tools", cwd }],
			["turn_context", { model: "gpt-5.3-codex" }],
			["response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Fix" }] }],
			[
				"response_item",
				{
					type: "function_call",
					call_id: "shell",
					name: "shell",
					arguments: JSON.stringify({ command: ["bash", "-lc", "make test"], workdir: "/w", timeout_ms: 1500 }),
				},
			],
			[
				"response_item",
				{
					type: "function_call_output",
					call_id: "shell",
					output: "Exit code: 1\nWall time: 0.5 seconds\nOutput:\nFAIL",
				},
			],
			[
				"response_item",
				{
					type: "function_call",
					call_id: "exec",
					name: "exec_command",
					arguments: JSON.stringify({ cmd: "git status" }),
				},
			],
			[
				"response_item",
				{
					type: "function_call_output",
					call_id: "exec",
					output:
						"Chunk ID: 1\nWall time: 0.0100 seconds\nProcess exited with code 0\nOriginal token count: 1\nOutput:\nclean",
				},
			],
			[
				"response_item",
				{
					type: "custom_tool_call",
					call_id: "patch",
					name: "apply_patch",
					input: "*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n*** End Patch",
				},
			],
			[
				"event_msg",
				{
					type: "patch_apply_end",
					call_id: "patch",
					success: true,
					changes: {
						"/w/a.ts": { type: "update", unified_diff: "@@ -2,2 +2,2 @@\n keep\n-old\n+new\n", move_path: null },
					},
				},
			],
			["response_item", { type: "custom_tool_call_output", call_id: "patch", output: "Success. Updated a.ts" }],
			[
				"response_item",
				{
					type: "function_call",
					call_id: "plan",
					name: "update_plan",
					arguments: JSON.stringify({ plan: [{ step: "Fix", status: "in_progress" }] }),
				},
			],
			["response_item", { type: "function_call_output", call_id: "plan", output: "Plan updated" }],
		];
		const file = await writeJsonl(
			path.join(tempRoot, ".codex", "sessions", "rollout-codex-tools.jsonl"),
			records.map(([type, payload], second) => ({
				timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(),
				type,
				payload,
			})),
		);
		const manager = await new CodexSessionStore(path.join(tempRoot, ".codex")).load({
			source: "codex",
			id: "codex-tools",
			path: file,
			cwd,
			created: new Date(),
			modified: new Date(),
		});

		const calls = toolCalls(assistants(manager));
		expect(calls.map(call => [call.name, call.arguments])).toEqual([
			["bash", { command: "make test", cwd: "/w", timeout: 2 }],
			["bash", { command: "git status" }],
			["edit", { input: "*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n*** End Patch" }],
			["todo", { op: "init", list: [{ phase: "Tasks", items: ["Fix"] }] }],
		]);
		// Replayed to Codex, the patch is still its `apply_patch` custom tool.
		expect(calls[2]?.customWireName).toBe("apply_patch");
		const [shell, exec, patch] = toolResults(manager);
		expect(shell).toMatchObject({
			toolName: "bash",
			isError: true,
			content: [{ type: "text", text: "FAIL\n\n[exit code 1]" }],
			details: { exitCode: 1, wallTimeMs: 500, timeoutSeconds: 2 },
		});
		expect(exec).toMatchObject({
			isError: false,
			content: [{ type: "text", text: "clean" }],
			details: { wallTimeMs: 10 },
		});
		expect(exec?.details).not.toHaveProperty("exitCode");
		expect(patch).toMatchObject({
			toolName: "edit",
			content: [{ type: "text", text: "Success. Updated a.ts" }],
			details: { path: "/w/a.ts", diff: " 2|keep\n-3|old\n+3|new", firstChangedLine: 3, op: "update" },
		});
		expect(getLatestTodoPhasesFromEntries(manager.getEntries())).toEqual([
			{ name: "Tasks", tasks: [{ content: "Fix", status: "in_progress" }] },
		]);
	});

	it("reads newer Codex rollouts: turn items repeat no message, and a code-mode script becomes an eval cell", async () => {
		const cwd = path.join(tempRoot, "codex-items");
		const item = (value: Record<string, unknown>) => ({ type: "item_completed", turn_id: "t1", item: value });
		const scriptOutput = (status: string, text: string) => [
			{ type: "input_text", text: `Script ${status}\nWall time 0.3 seconds\nOutput:\n` },
			{ type: "input_text", text },
		];
		const records: Array<[string, Record<string, unknown>]> = [
			["session_meta", { id: "codex-items", cwd }],
			["turn_context", { model: "gpt-6.1-sol" }],
			[
				"response_item",
				{
					type: "message",
					role: "user",
					content: [
						{ type: "input_text", text: "<environment_context>\n  <cwd>/w</cwd>\n</environment_context>" },
					],
				},
			],
			["response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "Play music\n" }] }],
			["event_msg", item({ type: "UserMessage", id: "u1", content: [{ type: "text", text: "Play music\n" }] })],
			["event_msg", item({ type: "Reasoning", id: "rs_1", summary_text: ["Find a player"], raw_content: [] })],
			[
				"response_item",
				{ type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Find a player" }] },
			],
			["event_msg", item({ type: "AgentMessage", id: "msg_1", content: [{ type: "Text", text: "Looking." }] })],
			[
				"response_item",
				{ type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "Looking." }] },
			],
			[
				"response_item",
				{
					type: "custom_tool_call",
					call_id: "script",
					name: "exec",
					input: 'text(await tools.exec_command({cmd: "ls"}));',
				},
			],
			[
				"event_msg",
				item({
					type: "CommandExecution",
					id: "exec-1",
					command: ["/bin/zsh", "-lc", "ls"],
					status: "completed",
					aggregated_output: "a.mp3",
					exit_code: 0,
				}),
			],
			[
				"event_msg",
				item({
					type: "McpToolCall",
					id: "exec-2",
					server: "codex_apps",
					tool: "search",
					arguments: { q: "lofi" },
					status: "completed",
					result: { content: [{ type: "text", text: "found" }] },
				}),
			],
			["event_msg", item({ type: "Extension", kind: "web.search", id: "exec-3", query: "lofi girl" })],
			[
				"response_item",
				{ type: "custom_tool_call_output", call_id: "script", output: scriptOutput("completed", "a.mp3") },
			],
			["response_item", { type: "custom_tool_call", call_id: "broken", name: "exec", input: "nope()" }],
			[
				"response_item",
				{
					type: "custom_tool_call_output",
					call_id: "broken",
					output: scriptOutput("failed", "ReferenceError: nope"),
				},
			],
			// A turn item no response item holds: the only record of that reply.
			["event_msg", item({ type: "AgentMessage", id: "msg_2", content: [{ type: "Text", text: "Playing now." }] })],
		];
		const file = await writeJsonl(
			path.join(tempRoot, ".codex", "sessions", "rollout-codex-items.jsonl"),
			records.map(([type, payload], ordinal) => ({
				timestamp: new Date(Date.UTC(2026, 9, 21, 0, 0, ordinal)).toISOString(),
				ordinal,
				type,
				payload,
			})),
		);
		const manager = await new CodexSessionStore(path.join(tempRoot, ".codex")).load({
			source: "codex",
			id: "codex-items",
			path: file,
			cwd,
			created: new Date(),
			modified: new Date(),
		});

		const messages = manager
			.getEntries()
			.flatMap(entry => (entry.type === "message" ? [entry.message] : []))
			.map(message =>
				message.role === "toolResult"
					? `result:${message.toolName}`
					: message.role === "assistant"
						? message.content.map(block => block.type).join("+")
						: message.role,
			);
		expect(messages).toEqual([
			"user",
			"thinking",
			"text",
			"toolCall",
			"result:eval",
			"toolCall",
			"result:eval",
			"text",
		]);
		// Context Codex injected as a user message is no prompt: the transcript hides it, the model still has it.
		expect(manager.getEntries().filter(entry => entry.type === "custom_message")).toMatchObject([
			{
				customType: "codex-context",
				display: false,
				content: [{ type: "text", text: "<environment_context>\n  <cwd>/w</cwd>\n</environment_context>" }],
			},
		]);
		expect(
			buildSessionContext(manager.getEntries()).messages.some(message =>
				JSON.stringify(message).includes("<environment_context>"),
			),
		).toBe(true);
		const [script, broken] = toolCalls(assistants(manager));
		// A code-mode script replays as omp's own eval, not as Codex's `exec` custom tool.
		expect(script).toEqual({
			type: "toolCall",
			id: "script",
			name: "eval",
			arguments: { language: "js", code: 'text(await tools.exec_command({cmd: "ls"}));' },
		});
		expect(broken?.name).toBe("eval");
		const [ran, failed] = toolResults(manager);
		expect(ran).toMatchObject({
			isError: false,
			content: [{ type: "text", text: "a.mp3" }],
			details: {
				cells: [
					{
						language: "js",
						status: "complete",
						durationMs: 300,
						output: "a.mp3",
						statusEvents: [
							{ op: "run", cmd: "ls", code: 0, output: "a.mp3" },
							{ op: "mcp__codex_apps_search", chars: 5 },
							{ op: "web_search", query: "lofi girl" },
						],
					},
				],
			},
		});
		expect(failed).toMatchObject({
			isError: true,
			content: [{ type: "text", text: "ReferenceError: nope" }],
			details: { isError: true, cells: [{ status: "error" }] },
		});
		expect(failed?.details).not.toHaveProperty("cells.0.statusEvents");
	});
});

it("lists foreign sessions recorded in the launch folder first, every session behind Tab", async () => {
	const here = path.join(tempRoot, "here");
	await fs.mkdir(here);
	const session = (id: string, cwd: string): ForeignSessionInfo => ({
		source: "claude",
		id,
		path: path.join(tempRoot, `${id}.jsonl`),
		cwd,
		created: new Date(0),
		modified: new Date(0),
	});
	const { folder, all } = foreignSessionListings(
		[
			session("local", `${here}${path.sep}`),
			session("elsewhere", path.join(tempRoot, "there")),
			session("nested", path.join(here, "sub")),
		],
		here,
	);
	expect(folder.map(row => row.id)).toEqual(["local"]);
	expect(all.map(row => row.id)).toEqual(["local", "elsewhere", "nested"]);
});
