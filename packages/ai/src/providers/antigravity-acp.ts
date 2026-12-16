/**
 * Drives Google's official `antigravity-acp` binary (the ACP Registry release)
 * as an agent-as-model. omp is a plain ACP *client*: it spawns the unmodified
 * server, opens one ACP session per omp chat session, forwards the latest
 * prompt, and renders the agent's own stream back as omp deltas. The binary
 * owns the Google sign-in. Session tools travel over MCP, not in the prompt.
 *
 * The agent runs its OWN tools (file edits, terminal) inside the session cwd.
 * Their `tool_call`/`tool_call_update` notifications become real `toolCall`
 * content blocks stamped `kCursorExecResolved` — the same carrier Cursor's
 * server-side exec channel uses — so the transcript and TUI render them as
 * ordinary tool cards while `agent-loop.ts` skips execution (the binary
 * already performed the side effect; running it again would double-apply it).
 * The paired `toolResult` message is built from the update's `rawOutput` and
 * routed through `onToolResult`, exactly like Cursor's exec results.
 * Permission decisions belong to the live host and apply to one request only.
 */
import {
	getAntigravityAcpInstall,
	ensureAntigravityProfile,
	connectAntigravityAcp,
	parseAntigravityAcpAuthUrl,
	type AntigravityAcpConnection,
} from "@oh-my-pi/pi-utils/antigravity";
import { editDiffString } from "@oh-my-pi/pi-natives";
import type { Client, ContentBlock, SessionConfigOption, SessionUpdate, ToolCallUpdate } from "@oh-my-pi/pi-utils/acp";
import { isRecord, logger, VERSION } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { extractProviderRetryHint } from "../utils/retry-after";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import type {
	AcpToolHost,
	AssistantMessage,
	Context,
	CursorToolResultHandler,
	Message,
	Model,
	ProviderContext,
	ProviderSessionState,
	StreamFunction,
	StreamOptions,
	TextContent,
	ToolCall,
	ToolResultMessage,
} from "../types";
import { kCursorExecResolved } from "../utils/block-symbols";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { startAcpMcpBridge, type AcpMcpBridge } from "./antigravity-acp-mcp";

export const ANTIGRAVITY_ACP_PROVIDER_ID = "antigravity";
export const ANTIGRAVITY_ACP_API = "antigravity-acp";

/** Permission mode requested for the ACP session; maps to the binary's own modes. */
export type AntigravityPermissionMode = "default" | "auto_edit" | "yolo";

export interface AntigravityAcpOptions extends StreamOptions {
	cwd?: string;
	reasoning?: Effort;
	disableReasoning?: boolean;
	/** Unset restores default, including after a more permissive turn. */
	permissionMode?: AntigravityPermissionMode;
	/**
	 * Pairs each mirrored toolCall block with its synthesized toolResult —
	 * the same sink the Agent stamps on provider calls for server-executed
	 * tools (`streamSimple` fills it from `SimpleStreamOptions.cursorOnToolResult`).
	 */
	cursorOnToolResult?: CursorToolResultHandler;
}

/** Cancel grace after the caller aborts: ACP cancel, then hard process kill. */
const CANCEL_KILL_GRACE_MS = 5_000;
/** Bound for replaying prior turns on a cold session (chars; ~1 token/char). */
const REPLAY_CHAR_BUDGET = 400_000;
const REPLAY_NOTE =
	"[Context note: this is a fresh Antigravity session. Earlier conversation is replayed below as plain text; tool output from earlier turns is not included.]\n\n";

interface AntigravityAcpStreamState {
	stream: AssistantMessageEventStream;
	output: AssistantMessage;
	activeTextIndex?: number;
	activeThinkingIndex?: number;
}

/** One live ACP session bound to one omp chat session. */
interface AntigravityAcpSession {
	connection: AntigravityAcpConnection;
	closed: boolean;
	sessionId: string;
	delivered: Map<string, string>;
	host?: AcpToolHost;
	bridge?: AcpMcpBridge;
	toolTurn?: AbortController;
	toolNames: string;
	configOptions: SessionConfigOption[];
	/** Last wire model id selected through `configOptions`. */
	selectedModelId?: string;
	/** Mode id currently set, when the agent advertises modes. */
	currentModeId?: string;
	modeIds: string[];
	context: ProviderContext;
	contextUsage?: ProviderContext["usage"];
	compactAdvertised: boolean;
	initialUpdates?: { sessionId: string; update: SessionUpdate }[];
	/** Turn currently streaming; session/update notifications route to it. */
	activeTurn?: AntigravityAcpTurn;
	/** Exclusive owner from before spawn through prompt settlement. */
	onClose?: (error: Error) => void;
	close(): void;
}

interface AntigravityAcpTurn {
	state: AntigravityAcpStreamState;
	quotaCandidate?: string;
	/** toolCallId → mirrored toolCall block awaiting completion/pairing. */
	blocks: Map<string, TrackedToolBlock>;
	/**
	 * `pending` frames held back without a block: in approval mode the binary
	 * first echoes the call it is about to ask permission for (same
	 * `toolCallId` as the `session/request_permission` request). Mirroring
	 * that echo would show a card for a call that may never run; the
	 * execution frames that follow create the block and inherit its diff.
	 * Auto-approved runs execute under a DIFFERENT id (`<session>:N`) with
	 * no diff/rawInput on their frames. Match by kind+target only when a
	 * single pending id qualifies. Retired ids suppress late tombstones.
	 */
	pendingFrames: Map<string, ToolFrame>;
	retiredEchoIds: Set<string>;
	/** Pairs each mirrored block with a synthesized toolResult (Cursor-exec path). */
	onToolResult?: CursorToolResultHandler;
	onUpdate(update: SessionUpdate): void;
	/** Close + pair blocks left unfinished when the turn ends without their status. */
	flushUnfinished(): void;
}

export function antigravityAcpProviderSessionStateKey(cwd: string, sessionId: string | undefined): string {
	return `antigravity-acp\u0000${cwd}\u0000${sessionId ?? ""}`;
}

function getProviderSession(
	providerSessionState: Map<string, ProviderSessionState> | undefined,
	cwd: string,
	sessionId: string | undefined,
): AntigravityAcpSession | undefined {
	if (!providerSessionState) return undefined;
	const key = antigravityAcpProviderSessionStateKey(cwd, sessionId);
	return providerSessionState.get(key) as AntigravityAcpSession | undefined;
}

function createProviderSession(
	providerSessionState: Map<string, ProviderSessionState>,
	cwd: string,
	sessionId: string | undefined,
): AntigravityAcpSession {
	const key = antigravityAcpProviderSessionStateKey(cwd, sessionId);
	const session: AntigravityAcpSession = {
		connection: undefined as unknown as AntigravityAcpConnection,
		closed: false,
		toolNames: "",
		modeIds: [],
		sessionId: "",
		delivered: new Map(),
		configOptions: [],
		compactAdvertised: false,
		context: {
			get usage() {
				return sessionAlive(session) ? session.contextUsage : undefined;
			},
			get canCompact() {
				return sessionAlive(session) && session.compactAdvertised;
			},
			compact: signal => compactSession(session, signal),
		},
		close() {
			if (session.closed) return;
			session.closed = true;
			session.toolTurn?.abort();
			session.bridge?.close();
			if (providerSessionState.get(key) === session) providerSessionState.delete(key);
			session.onClose?.(new Error("The Antigravity server process exited or closed mid-turn."));
			killProviderSession(session);
		},
	};
	providerSessionState.set(key, session);
	return session;
}

function killProviderSession(session: AntigravityAcpSession): void {
	session.activeTurn = undefined;
	try {
		session.connection?.kill();
	} catch (error) {
		logger.debug("Antigravity ACP kill failed", {
			reason: error instanceof Error ? error.message : String(error),
		});
	}
}

/** True when the live process/transport is unusable and must be rebuilt. */
function sessionAlive(session: AntigravityAcpSession): boolean {
	return (
		!session.closed &&
		session.connection?.child !== undefined &&
		session.connection.child.exitCode === null &&
		session.connection.connection.signal.aborted === false &&
		session.sessionId !== ""
	);
}

export const streamAntigravityAcp: StreamFunction<"antigravity-acp"> = (
	model: Model<"antigravity-acp">,
	context: Context,
	options: AntigravityAcpOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();
	const output = createAssistantMessage(model);
	stream.push({ type: "start", partial: output });
	const state: AntigravityAcpStreamState = { stream, output };

	void runAntigravityAcpTurn(model, context, options, state).catch(error => {
		if (!stream.done) {
			const reason = options.signal?.aborted ? "aborted" : "error";
			output.stopReason = reason;
			if (reason === "error") output.errorMessage = antigravityAcpErrorText(error);
			stream.push({ type: "error", reason, error: output });
		}
	});

	return stream;
};

// Some ACP agents skip request_permission for MCP. Require consent at the actual
// call boundary too, consuming an identical prior decision at most once per turn.
function turnToolHost(host: AcpToolHost): AcpToolHost {
	const grants: { title: string; input: unknown }[] = [];
	return {
		list: () => host.list(),
		confirmNative: host.confirmNative?.bind(host),
		async confirm(title, input, signal) {
			// ACP repeats the flat input inside `arguments` unless that field belongs to the tool itself.
			if (
				(title === "omp_mcp_list" || title === "omp_skills_list" || title === "omp_skills_read") &&
				isRecord(input)
			) {
				const { arguments: nested, ...flat } = input;
				if (isRecord(nested) && Bun.deepEquals(nested, flat, true)) input = flat;
			}
			if (!(await host.confirm(title, input, signal)) || signal.aborted) return false;
			grants.push({ title, input });
			return true;
		},
		async call(name, args, signal) {
			const title = `omp_${name}`;
			const grant = grants.findIndex(entry => entry.title === title && Bun.deepEquals(entry.input, args, true));
			if (grant >= 0) grants.splice(grant, 1);
			else if (!(await host.confirm(title, args, signal))) {
				return { isError: true, content: [{ type: "text", text: "Permission denied." }] };
			}
			signal.throwIfAborted();
			return host.call(name, args, signal);
		},
	};
}

/** Chat and slash commands share the wire, but only chat installs a turn and tool host. */
function beginOperation(live: AntigravityAcpSession, abort?: AbortSignal) {
	const closed = Promise.withResolvers<never>();
	live.onClose = closed.reject;
	let dispatched = false;
	let cancelTimer: NodeJS.Timeout | undefined;
	const onAbort = (): void => {
		live.toolTurn?.abort();
		if (!dispatched) {
			live.close();
			return;
		}
		// ACP cancel first: the agent finishes its current step and answers the
		// prompt with stopReason "cancelled". The kill is the backstop.
		live.connection.connection.cancel({ sessionId: live.sessionId }).catch(() => {});
		cancelTimer = setTimeout(() => live.close(), CANCEL_KILL_GRACE_MS);
	};
	abort?.addEventListener("abort", onAbort, { once: true });
	return {
		closed: closed.promise,
		prompt(prompt: ContentBlock[]) {
			abort?.throwIfAborted();
			if (!sessionAlive(live)) throw new Error("Antigravity ACP session closed before dispatch.");
			dispatched = true;
			return Promise.race([
				live.connection.connection.prompt({ sessionId: live.sessionId, prompt }),
				closed.promise,
			]);
		},
		[Symbol.dispose]() {
			clearTimeout(cancelTimer);
			abort?.removeEventListener("abort", onAbort);
			live.onClose = undefined;
		},
	};
}

async function compactSession(session: AntigravityAcpSession, signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted();
	if (session.onClose) throw new AIError.ConfigurationError("Antigravity already has a turn in progress.");
	if (!session.context.canCompact) throw new AIError.ConfigurationError("Antigravity /compact is unavailable.");
	using operation = beginOperation(session, signal);
	try {
		// Never inherit an auto-approval mode from the previous chat turn.
		if (session.currentModeId !== "default") {
			await Promise.race([applyPermissionMode(session, "default"), operation.closed]);
		}
		if (session.currentModeId !== "default" || !session.context.canCompact) {
			throw new AIError.ConfigurationError("Antigravity /compact is unavailable.");
		}
		const before = session.contextUsage;
		const response = await operation.prompt([{ type: "text", text: "/compact" }]);
		if (response.stopReason !== "end_turn") throw new Error(`Antigravity /compact stopped: ${response.stopReason}`);
		session.delivered.clear();
		// Invalidate only the pre-command reading, not a fresh (even identical) snapshot.
		if (session.contextUsage === before) session.contextUsage = undefined;
	} catch (error) {
		signal?.throwIfAborted();
		throw error;
	}
	signal?.throwIfAborted();
}

async function runAntigravityAcpTurn(
	model: Model<"antigravity-acp">,
	context: Context,
	options: AntigravityAcpOptions,
	state: AntigravityAcpStreamState,
): Promise<void> {
	const abort = options.signal;
	abort?.throwIfAborted();
	const cwd = options.cwd ?? process.cwd();
	const pool = options.providerSessionState;
	if (!pool) {
		throw new AIError.ConfigurationError(
			"Antigravity requires session-scoped provider state (providerSessionState).",
		);
	}
	const existing = getProviderSession(pool, cwd, options.sessionId);
	if (existing?.onClose) throw new AIError.ConfigurationError("Antigravity already has a turn in progress.");
	// The agent discovers its tool catalog at session/new. Never reuse stale grants.
	const toolNames =
		options.acpToolHost
			?.list()
			.map(tool => tool.name)
			.join(",") ?? "";
	const cold = !existing || !sessionAlive(existing) || existing.toolNames !== toolNames;
	if (cold) existing?.close();
	const live = cold ? createProviderSession(pool, cwd, options.sessionId) : existing;
	live.toolNames = toolNames;
	live.host = options.acpToolHost && turnToolHost(options.acpToolHost);
	using operation = beginOperation(live, abort);
	let turn: AntigravityAcpTurn | undefined;

	try {
		if (cold) await Promise.race([startAntigravityAcpSession(live, cwd), operation.closed]);
		if (!sessionAlive(live)) throw new AIError.ConfigurationError("Antigravity ACP session could not start.");
		await Promise.race([applySessionConfig(live, model, options), operation.closed]);
		if (live.currentModeId !== (options.permissionMode ?? "default")) {
			throw new AIError.ConfigurationError("Antigravity permission mode changed before dispatch.");
		}
		const prompt = buildPromptBlocks(context, cold);
		const delivered = new Map<string, string>();
		const updates: ContentBlock[] = [];
		const snapshot = await options.acpToolHost?.appContext?.();
		abort?.throwIfAborted();
		for (const { key, text } of snapshot ?? []) {
			const digest = Bun.SHA256.hash(text, "hex");
			delivered.set(key, digest);
			if (live.delivered.get(key) !== digest)
				updates.push({ type: "text", text: JSON.stringify({ appContext: key, text }) });
		}
		for (const key of live.delivered.keys()) {
			if (!delivered.has(key))
				updates.push({ type: "text", text: JSON.stringify({ appContext: key, removed: true }) });
		}
		if (updates.length) prompt.unshift(...updates);
		turn = createTurn(state, live, options);
		live.activeTurn = turn;
		if (live.host) live.toolTurn = new AbortController();
		const response = await operation.prompt(prompt);
		applyUsage(state.output, response.usage);
		const cancelled = abort?.aborted || response.stopReason === "cancelled";
		const notice = turn.quotaCandidate?.trim();
		if (
			!cancelled &&
			response.stopReason === "end_turn" &&
			response.usage == null &&
			notice &&
			QUOTA_NOTICE.test(notice) &&
			(extractProviderRetryHint(model.provider, notice, model.baseUrl) ?? 0) > 0
		) {
			state.output.errorMessage = notice;
			finishStream(state, turn, "error");
			return;
		}
		if (turn.quotaCandidate) emitText(state, turn.quotaCandidate);
		if (!cancelled && response.stopReason === "end_turn") live.delivered = delivered;
		finishStream(state, turn, cancelled ? "aborted" : mapStopReason(response.stopReason));
	} catch (error) {
		live.close();
		if (!turn) throw error;
		if (!abort?.aborted) state.output.errorMessage = antigravityAcpErrorText(error);
		finishStream(state, turn, abort?.aborted ? "aborted" : "error");
	} finally {
		live.toolTurn?.abort();
		live.toolTurn = undefined;
		live.host = undefined;
		live.activeTurn = undefined;
	}
}

// The runtime reports a rejected prompt as a successful text-only end_turn.
// Hold just the possible notice so a retry never replays visible output or tool work.
const QUOTA_HEADING = "Usage Limit Reached";
const QUOTA_NOTICE =
	/^Usage Limit Reached\s+You have reached your current quota for this period\.\s+Your limit will reset in \d+ (?:days?|hours?|minutes?|seconds?)(?:(?:,? | and )\d+ (?:days?|hours?|minutes?|seconds?))*\.?$/;

function createTurn(
	state: AntigravityAcpStreamState,
	session: AntigravityAcpSession,
	options: AntigravityAcpOptions,
): AntigravityAcpTurn {
	const byId = new Map<string, TrackedToolBlock>();
	const pending = new Map<string, ToolFrame>();
	const turn: AntigravityAcpTurn = {
		state,
		quotaCandidate: "",
		blocks: byId,
		pendingFrames: pending,
		retiredEchoIds: new Set(),
		onToolResult: options.cursorOnToolResult,
		onUpdate(update) {
			if (
				turn.quotaCandidate !== undefined &&
				update.sessionUpdate === "agent_message_chunk" &&
				update.content.type === "text"
			) {
				const candidate = turn.quotaCandidate + update.content.text;
				if (
					candidate.length <= 256 &&
					(QUOTA_HEADING.startsWith(candidate.trimStart()) || candidate.trimStart().startsWith(QUOTA_HEADING))
				) {
					turn.quotaCandidate = candidate;
					return;
				}
			}
			if (
				update.sessionUpdate === "agent_message_chunk" ||
				update.sessionUpdate === "agent_thought_chunk" ||
				update.sessionUpdate === "tool_call" ||
				update.sessionUpdate === "tool_call_update" ||
				update.sessionUpdate === "plan"
			) {
				if (turn.quotaCandidate) emitText(state, turn.quotaCandidate);
				turn.quotaCandidate = undefined;
			}
			switch (update.sessionUpdate) {
				case "agent_message_chunk":
					if (update.content.type === "text") emitText(state, update.content.text);
					return;
				case "agent_thought_chunk":
					if (update.content.type === "text") emitThinking(state, update.content.text);
					return;
				case "tool_call":
				case "tool_call_update":
					// Direction B: the binary already executed this tool in our
					// cwd. Mirror it as a real toolCall block stamped
					// `kCursorExecResolved` (the Cursor server-exec carrier) so
					// the transcript/TUI render an ordinary tool card while
					// `agent-loop` skips re-execution, and pair it with a
					// toolResult built from `rawOutput`.
					handleToolUpdate(turn, state, update);
					return;
				case "plan": {
					const lines = update.entries.map(entry => `- [${entry.status}] ${entry.content}`).join("\n");
					if (lines) emitThinking(state, `\nPlan:\n${lines}\n`);
					return;
				}
				case "config_option_update":
					session.configOptions = update.configOptions;
					return;
				default:
					return;
			}
		},
		flushUnfinished() {
			for (const tracked of byId.values()) {
				if (tracked.ended) continue;
				endToolBlock(state, tracked);
				void deliverToolResult(turn, tracked, "The turn ended before this call reported completion.", true);
			}
		},
	};
	return turn;
}

/** A live toolCall block mirrored from ACP, pending its tool_result pairing. */
interface TrackedToolBlock {
	block: ToolCall & { [kCursorExecResolved]?: true };
	contentIndex: number;
	frame: ToolFrame;
	outputText?: string;
	ended: boolean;
	paired: boolean;
}

/** ACP `kind` → omp built-in tool name, so the TUI picks the native renderer. */
function mapToolName({ kind, title, rawInput }: ToolFrame): string {
	switch (kind) {
		case "edit":
		case "delete":
		case "move":
			return "edit";
		case "read":
			return "read";
		case "search":
			return "grep";
		case "execute":
			return "bash";
		case "fetch":
			return fetchUrl(rawInput) ? "read" : "web_search";
		case "think":
		case "switch_mode":
			return "think";
		default:
			// ACP `other` / absent: keep the server's own title when it names
			// something, else a neutral label. Unknown names draw a generic card.
			return title?.trim() ? normalizeActivityTitle(title) : "Antigravity";
	}
}

/** Lowercase snake-ish label from a server title, safe as a tool name. */
function normalizeActivityTitle(title: string): string {
	const cleaned = title
		.trim()
		.toLowerCase()
		.replace(/\s+/g, "_")
		.replace(/[^a-z0-9_]/g, "")
		.slice(0, 48);
	return cleaned || "Antigravity";
}

/** ACP tool frame: the `tool_call` payload satisfies this superset shape. */
type ToolFrame = ToolCallUpdate & { sessionUpdate: "tool_call" | "tool_call_update" };

// Approval frames use Url; execution frames use url. This projects the
// already executed call for display only, never for permission decisions.
function fetchUrl(rawInput: unknown): string | undefined {
	const raw = asRecord(rawInput);
	const url = strOf(raw?.url ?? raw?.Url ?? raw?.URL);
	return url && /^https?:\/\//i.test(url) ? url : undefined;
}

function handleToolUpdate(turn: AntigravityAcpTurn, state: AntigravityAcpStreamState, update: ToolFrame): void {
	let tracked = turn.blocks.get(update.toolCallId);
	if (tracked?.ended || turn.retiredEchoIds.has(update.toolCallId)) return;
	if (!tracked) {
		const idEcho = turn.pendingFrames.get(update.toolCallId);
		if (update.status === "pending" || (idEcho && update.status == null)) {
			// Approval echo: the same `toolCallId` also arrives in the
			// `session/request_permission` request, and the call may never
			// run under this id (denied, or re-issued under a `<session>:N`
			// id by an auto-approved run). Hold it: its diff/rawInput seed
			// the card the execution frames open — matched by id when the
			// ids agree, or by kind+target when they do not.
			turn.pendingFrames.set(update.toolCallId, idEcho ? mergeFrames(idEcho, update) : update);
			return;
		}
		if (idEcho) turn.pendingFrames.delete(update.toolCallId);
		if (idEcho && update.status === "failed") {
			// A denied approval never ran. Do not let its diff seed another call.
			turn.retiredEchoIds.add(update.toolCallId);
			return;
		}
		const echoed = idEcho ?? claimEchoByTarget(turn, update);
		endText(state);
		endThinking(state);
		const frame = echoed ? mergeFrames(echoed, update) : update;
		const toolName = mapToolName(frame);
		const block: TrackedToolBlock["block"] = {
			type: "toolCall",
			id: update.toolCallId,
			name: toolName,
			arguments: toolArguments(frame, toolName),
			[kCursorExecResolved]: true,
		};
		state.output.content.push(block);
		tracked = {
			block,
			contentIndex: state.output.content.length - 1,
			frame,
			outputText: resultText(frame.rawOutput),
			ended: false,
			paired: false,
		};
		turn.blocks.set(update.toolCallId, tracked);
		state.stream.push({ type: "toolcall_start", contentIndex: tracked.contentIndex, partial: state.output });
	} else {
		const frame = mergeFrames(tracked.frame, update);
		tracked.frame = frame;
		tracked.outputText = resultText(update.rawOutput) ?? tracked.outputText;
		// Live cards choose a renderer at toolcall_start. Rebuild and result
		// pairing must use that same name, even as the progress title changes.
		if (update.rawInput != null || update.content?.length || update.locations?.length || update.title != null) {
			tracked.block.arguments = toolArguments(frame, tracked.block.name);
		}
	}

	const status = update.status;
	if (status === "completed" || status === "failed") {
		endToolBlock(state, tracked);
		const text =
			tracked.frame.kind === "fetch" && tracked.block.name === "read"
				? fetchResultText(tracked, status)
				: (tracked.outputText ?? contentText(tracked.frame) ?? (update.title?.trim() || status));
		void deliverToolResult(turn, tracked, text, status === "failed", tracked.frame.rawOutput);
	}
}

/** Overlay a later frame onto an earlier one; absent/null fields carry over. */
function mergeFrames(base: ToolFrame, next: ToolFrame): ToolFrame {
	const input = asRecord(next.rawInput);
	const output = asRecord(next.rawOutput);
	// Text and diffs may arrive in separate snapshots. Keep the latest of
	// each without concatenating repeated snapshots of the same payload.
	let content = next.content?.length ? next.content : base.content;
	if (next.content?.length && base.content?.length) {
		const hasText = next.content.some(item => item.type === "content" && item.content.type === "text");
		const hasDiff = next.content.some(item => item.type === "diff");
		const retained = base.content.filter(item =>
			item.type === "diff" ? !hasDiff : !hasText && item.type === "content" && item.content.type === "text",
		);
		if (retained.length) content = [...next.content, ...retained];
	}
	return {
		...base,
		...next,
		kind: next.kind ?? base.kind,
		title: next.title ?? base.title,
		content,
		locations: next.locations?.length ? next.locations : base.locations,
		rawInput: input ? { ...asRecord(base.rawInput), ...input } : (next.rawInput ?? base.rawInput),
		rawOutput: output ? { ...asRecord(base.rawOutput), ...output } : (next.rawOutput ?? base.rawOutput),
	};
}

function contentText(frame: ToolFrame): string | undefined {
	const parts: string[] = [];
	for (const item of frame.content ?? []) {
		if (item.type === "content" && item.content.type === "text" && item.content.text.trim()) {
			parts.push(item.content.text);
		}
	}
	return parts.length ? parts.join("\n") : undefined;
}

function fetchResultText(tracked: TrackedToolBlock, status: "completed" | "failed"): string {
	const { frame, outputText } = tracked;
	const input = asRecord(frame.rawInput);
	const output = asRecord(frame.rawOutput);
	const url = fetchUrl(input);
	// The native agent may see a page that ACP only describes with a short
	// tool label. The URL echoed during approval is not the page body.
	const text = contentText(frame)?.trim();
	const parts = [`ACP URL read ${status}: ${url ?? ""}`];
	for (const key of ["title", "summary", "content_path"]) {
		const value = strOf(output?.[key]) ?? strOf(input?.[key]);
		if (value?.trim()) parts.push(`${key}: ${value}`);
	}
	if (outputText && outputText !== url) parts.push(`ACP output: ${outputText}`);
	if (text && text !== url && text !== outputText) parts.push(text);
	const body = strOf(output?.content);
	if (body && body !== text && body !== outputText) parts.push(body);
	if (status === "completed" && !body && (!text || text === url)) {
		parts.push(
			"ACP did not expose a separate page body. The agent may have received more than this transcript shows.",
		);
	}
	return parts.join("\n");
}

function endToolBlock(state: AntigravityAcpStreamState, tracked: TrackedToolBlock): void {
	if (tracked.ended) return;
	tracked.ended = true;
	state.stream.push({
		type: "toolcall_end",
		contentIndex: tracked.contentIndex,
		toolCall: tracked.block,
		partial: state.output,
	});
}

async function deliverToolResult(
	turn: AntigravityAcpTurn,
	tracked: TrackedToolBlock,
	text: string,
	isError: boolean,
	rawOutput?: unknown,
): Promise<void> {
	if (tracked.paired) return;
	tracked.paired = true;
	const details = resultDetails(tracked, rawOutput);
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: tracked.block.id,
		toolName: tracked.block.name,
		content: [{ type: "text", text }],
		...(details ? { details } : {}),
		isError,
		timestamp: Date.now(),
	};
	try {
		await turn.onToolResult?.(result);
	} catch {
		// A rejecting transformer mirrors Cursor: the reserved payload stands.
	}
}

/**
 * Renderer-facing result details: `EditToolDetails`-shaped diff for edit
 * cards (from approval and execution frames),
 * bash-shaped exit code for command cards.
 */
function resultDetails(tracked: TrackedToolBlock, rawOutput?: unknown): Record<string, unknown> | undefined {
	if (tracked.block.name === "edit") return editMetaFromFrame(tracked.frame);
	if (tracked.block.name === "bash") {
		const rec = asRecord(rawOutput);
		const exitCode =
			typeof rec?.exitCode === "number"
				? rec.exitCode
				: typeof rec?.exit_code === "number"
					? rec.exit_code
					: undefined;
		return exitCode === undefined ? undefined : { exitCode };
	}
	return undefined;
}

/**
 * Identity key linking an approval echo to the execution frames of the same
 * call when their `toolCallId`s differ (auto-approved runs execute under a
 * `<session>:N` id): ACP kind + command line, or kind + target path.
 */
function echoTarget(update: ToolFrame): string | undefined {
	const raw = asRecord(update.rawInput);
	const kind = update.kind ?? "";
	if (kind === "fetch") {
		const url = fetchUrl(raw);
		return url && `fetch:${url}`;
	}
	if (kind === "execute") {
		const command = strOf(raw?.CommandLine ?? raw?.command_line ?? raw?.command);
		return command ? `execute:${command}` : undefined;
	}
	const path =
		strOf(raw?.TargetFile ?? raw?.file_path ?? raw?.path) ??
		update.locations?.find(loc => loc.path)?.path ??
		firstDiffPath(update);
	return path ? `${kind}:${path}` : undefined;
}

/** Use one source of truth so denial, retargeting and same-id runs cannot leave stale matches. */
function claimEchoByTarget(turn: AntigravityAcpTurn, update: ToolFrame): ToolFrame | undefined {
	if (!turn.pendingFrames.size || !update.kind) return undefined;
	const target = echoTarget(update);
	if (!target) return undefined;
	let echo: ToolFrame | undefined;
	for (const candidate of turn.pendingFrames.values()) {
		if (echoTarget(candidate) !== target) continue;
		if (echo) return undefined;
		echo = candidate;
	}
	if (echo) {
		turn.retiredEchoIds.add(echo.toolCallId);
		turn.pendingFrames.delete(echo.toolCallId);
	}
	return echo;
}

function firstDiffPath(update: ToolFrame): string | undefined {
	if (!Array.isArray(update.content)) return undefined;
	for (const item of update.content) {
		const rec = asRecord(item);
		if (rec?.type === "diff" && typeof rec.path === "string") return rec.path;
	}
	return undefined;
}

/** Unified-diff details for the edit card, built once from the merged frame. */
function editMetaFromFrame(
	frame: ToolFrame,
): { diff: string; op: "create" | "update"; path?: string; firstChangedLine?: number } | undefined {
	const diff = firstDiff(frame);
	if (!diff || (diff.oldText === undefined && diff.newText === undefined)) return undefined;
	const raw = asRecord(frame.rawInput);
	const path =
		strOf(raw?.TargetFile ?? raw?.file_path ?? raw?.path) ??
		frame.locations?.find(loc => loc.path)?.path ??
		firstDiffPath(frame);
	const op: "create" | "update" = diff.oldText === undefined ? "create" : "update";
	const rendered = editDiffString(diff.oldText ?? "", diff.newText ?? "", path);
	if (!rendered.diff) return undefined;
	const line = raw?.StartLine;
	const firstChangedLine =
		typeof line === "number" && Number.isFinite(line)
			? line
			: (frame.locations?.find(loc => typeof loc.line === "number")?.line ?? rendered.firstChangedLine);
	return { diff: rendered.diff, op, ...(path !== undefined ? { path } : {}), firstChangedLine };
}

/** Map an ACP tool frame onto the built-in tool's argument shape, for the TUI. */
function toolArguments(update: ToolFrame, toolName: string): Record<string, unknown> {
	const raw = asRecord(update.rawInput);
	const location = update.locations?.find(loc => loc.path)?.path;
	const diff = firstDiff(update);
	switch (toolName) {
		case "edit": {
			const path = strOf(raw?.TargetFile ?? raw?.file_path ?? raw?.path) ?? location ?? firstDiffPath(update);
			const out: Record<string, unknown> = {};
			if (path) out.path = path;
			// Render-only diff fields: the TUI edit renderer reads newText/diff.
			if (diff) {
				if (diff.oldText !== undefined) out.oldText = diff.oldText;
				if (diff.newText !== undefined) out.newText = diff.newText;
			}
			return out;
		}
		case "read": {
			if (update.kind === "fetch") return { path: fetchUrl(raw) };
			const path = strOf(raw?.file_path ?? raw?.TargetFile ?? raw?.path) ?? location;
			return path ? { path } : {};
		}
		case "bash": {
			const command = strOf(raw?.CommandLine ?? raw?.command_line ?? raw?.command);
			return command ? { command } : {};
		}
		case "grep": {
			const pattern = strOf(raw?.pattern ?? raw?.Pattern ?? raw?.query);
			const path = strOf(raw?.path ?? raw?.dir) ?? location;
			const out: Record<string, unknown> = {};
			if (pattern) out.pattern = pattern;
			if (path) out.path = path;
			return out;
		}
		default: {
			// Unknown/generic card: surface the raw input verbatim, plus the
			// server's title as intent so the working line has context.
			const out: Record<string, unknown> = raw ? { ...raw } : {};
			const title = update.title?.trim();
			if (title) out[INTENT_FIELD] = title;
			return out;
		}
	}
}

function firstDiff(update: { content?: unknown }): { oldText?: string; newText?: string } | undefined {
	if (!Array.isArray(update.content)) return undefined;
	for (const item of update.content) {
		const rec = asRecord(item);
		if (!rec) continue;
		if (rec.type === "diff" || typeof rec.newText === "string") {
			return {
				oldText: typeof rec.oldText === "string" ? rec.oldText : undefined,
				newText: typeof rec.newText === "string" ? rec.newText : undefined,
			};
		}
	}
	return undefined;
}

/** Flatten ACP `rawOutput` (string or structured object) into display text. */
function resultText(rawOutput: unknown): string | undefined {
	if (typeof rawOutput === "string") return rawOutput.trim() || undefined;
	const rec = asRecord(rawOutput);
	if (!rec) return undefined;
	for (const key of ["combinedOutput", "formatted_output", "output", "CommandOutput", "rawOutput", "text"]) {
		const value = rec[key];
		if (typeof value === "string" && value.trim()) return value;
	}
	return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function strOf(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

/**
 * Spawns + handshakes the binary for `session`. Sign-in state lives in the
 * profile home (the binary owns Google tokens); a signed-out binary fails the
 * authenticate call, surfaced as a configuration error pointing at `/login`.
 */
async function startAntigravityAcpSession(session: AntigravityAcpSession, cwd: string): Promise<void> {
	// No implicit download: the runtime is a ~100 MB third-party binary the
	// operator installs consciously (`omp antigravity install`, run by the
	// `/login antigravity` hook too). Model use without it is a hard error.
	const install = await getAntigravityAcpInstall();
	if (!install) {
		throw new AIError.ConfigurationError(
			"Antigravity ACP binary is not installed. Run `omp antigravity install` first.",
		);
	}
	const profileHome = await ensureAntigravityProfile("oauth-personal");
	if (session.closed) return;

	let authUrlText = "";
	const connection = await connectAntigravityAcp({
		executablePath: install.executablePath,
		profileHome,
		authType: "oauth-personal",
		workspaceDir: cwd,
		harnessPath: install.harnessPath,
		onAuthText: text => {
			authUrlText = (authUrlText + text).slice(-128 * 1024);
		},
		client: () => antigravityAcpClient(session),
	});
	session.connection = connection;
	if (session.closed) {
		// close() raced the async spawn, before it could see the child.
		killProviderSession(session);
		return;
	}
	void connection.exited.then(session.close);
	void connection.connection.closed.then(session.close);

	const initialized = await connection.connection.initialize({
		protocolVersion: 1,
		clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
		clientInfo: { name: "oh-my-pi", title: "oh-my-pi", version: VERSION },
	});

	// The personal sign-in is the only permitted flow; the binary accepts its
	// id even when `initialize` does not list it (API-key/Vertex methods exist
	// but are out of scope here).
	try {
		await connection.connection.authenticate({ methodId: "oauth-personal" });
	} catch (error) {
		const authUrl = authUrlText ? parseAntigravityAcpAuthUrl(authUrlText) : null;
		const hint = authUrl
			? ` The server offered a sign-in link (open it, then run /login antigravity): ${authUrl}`
			: " Run /login antigravity to sign in.";
		throw new AIError.ConfigurationError(`Antigravity sign-in required or failed.${hint}`, { cause: error });
	}

	if (session.closed) return;
	const mcp = initialized.agentCapabilities?.mcpCapabilities;
	if (session.toolNames && mcp && typeof mcp === "object" && "http" in mcp && mcp.http === true) {
		session.bridge = startAcpMcpBridge(
			() => session.host,
			() => session.toolTurn?.signal,
		);
	}
	// An agent can advertise commands before session/new returns the ID to match them against.
	session.initialUpdates = [];
	const created = await connection.connection.newSession({
		cwd,
		mcpServers: session.bridge ? [session.bridge.server] : [],
	});
	session.sessionId = created.sessionId;
	for (const { sessionId, update } of session.initialUpdates) {
		if (sessionId === session.sessionId) applyContextUpdate(session, update);
	}
	session.initialUpdates = undefined;
	session.configOptions = created.configOptions ?? [];
	session.currentModeId = created.modes?.currentModeId;
	session.modeIds = created.modes?.availableModes.map(mode => mode.id) ?? [];
}

function antigravityAcpClient(session: AntigravityAcpSession): Client {
	return {
		async requestPermission(params) {
			// Do not make a persistent decision or answer an interaction on the user's behalf.
			if (session.closed || !session.activeTurn || params.sessionId !== session.sessionId) {
				return { outcome: { outcome: "cancelled" } };
			}
			const host = session.host;
			const signal = session.toolTurn?.signal;
			const allow = params.options?.find(option => option.kind === "allow_once");
			const title = params.toolCall.title;
			if (host && signal && !signal.aborted && allow && !params.toolCall.toolCallId.startsWith("interaction_")) {
				const request = params.toolCall;
				const tool = session.bridge && host.list().find(candidate => title === `omp_${candidate.name}`);
				const command = isRecord(request.rawInput) && typeof request.rawInput.CommandLine === "string";
				let approved = false;
				try {
					if (tool && title && !command && (!request.kind || request.kind === "other")) {
						approved = await host.confirm(title, request.rawInput, signal);
					} else if (!title?.startsWith("omp_") && host.confirmNative) {
						approved = await host.confirmNative(request, signal);
					}
				} catch {
					// A failed policy lookup or closed dialog is not consent.
				}
				if (approved && !signal.aborted && (!tool || host.list().some(candidate => candidate.name === tool.name))) {
					return { outcome: { outcome: "selected", optionId: allow.optionId } };
				}
			}
			const reject = params.options?.find(option => option.kind === "reject_once");
			if (reject) return { outcome: { outcome: "selected", optionId: reject.optionId } };
			return { outcome: { outcome: "cancelled" } };
		},
		sessionUpdate(params) {
			if (!session.closed && session.initialUpdates) {
				const kind = params.update.sessionUpdate;
				if (kind === "usage_update" || kind === "available_commands_update") session.initialUpdates.push(params);
				return;
			}
			if (session.closed || !session.sessionId || params.sessionId !== session.sessionId) return;
			const update = params.update;
			if (update.sessionUpdate === "usage_update" || update.sessionUpdate === "available_commands_update") {
				applyContextUpdate(session, update);
				return;
			}
			if (update.sessionUpdate === "current_mode_update") session.currentModeId = update.currentModeId;
			session.activeTurn?.onUpdate(update);
		},
	};
}

function applyContextUpdate(session: AntigravityAcpSession, update: SessionUpdate): void {
	if (update.sessionUpdate === "usage_update") {
		const { used, size } = update;
		if (Number.isSafeInteger(used) && Number.isSafeInteger(size) && size > 0 && used >= 0 && used <= size) {
			session.contextUsage = Object.freeze({ used, size });
		}
	} else if (update.sessionUpdate === "available_commands_update") {
		session.compactAdvertised =
			Array.isArray(update.availableCommands) &&
			update.availableCommands.some(command => command?.name === "compact");
	}
}

async function applyPermissionMode(session: AntigravityAcpSession, modeId: AntigravityPermissionMode): Promise<void> {
	if (!session.modeIds.includes(modeId)) {
		throw new AIError.ConfigurationError(`Antigravity permission mode '${modeId}' is unavailable.`);
	}
	if (session.currentModeId !== modeId) {
		try {
			await session.connection.connection.setSessionMode({ sessionId: session.sessionId, modeId });
			session.currentModeId = modeId;
		} catch (cause) {
			throw new AIError.ConfigurationError(`Could not set Antigravity permission mode '${modeId}'.`, { cause });
		}
	}
}

/** Model + thought-level selection, re-applied every turn (cheap when unchanged). */
async function applySessionConfig(
	session: AntigravityAcpSession,
	model: Model<"antigravity-acp">,
	options: AntigravityAcpOptions,
): Promise<void> {
	await applyPermissionMode(session, options.permissionMode ?? "default");
	const modelOption = session.configOptions.find(option => option.id === "model" && option.type === "select");
	if (!modelOption || modelOption.type !== "select") return;
	const choices = modelOption.options.map(option => option.value);
	const wanted = resolveAntigravityWireModel(model.id, choices);
	if (wanted === undefined) {
		throw new AIError.ConfigurationError(
			`Antigravity model '${model.id}' is unavailable for this Google account. Pick a model the account serves (check /model).`,
		);
	}
	if (wanted !== session.selectedModelId) {
		const response = await session.connection.connection.setSessionConfigOption({
			sessionId: session.sessionId,
			configId: "model",
			value: wanted,
		});
		session.configOptions = response.configOptions;
		session.selectedModelId = wanted;
	}

	const thinkOption = session.configOptions.find(
		option => option.category === "thought_level" && option.type === "select",
	);
	if (!thinkOption || thinkOption.type !== "select") return;
	const effort = options.reasoning && !options.disableReasoning ? options.reasoning : undefined;
	const fromSku = tierOfModelId(model.id);
	const wantedLevel = pickThinkingLevel(thinkOption, effort ?? fromSku);
	if (wantedLevel !== undefined && wantedLevel !== thinkOption.currentValue) {
		const response = await session.connection.connection.setSessionConfigOption({
			sessionId: session.sessionId,
			configId: thinkOption.id,
			value: wantedLevel,
		});
		session.configOptions = response.configOptions;
	}
}

/**
 * The bundled SKUs carry tier suffixes (`gemini-3.7-flash-high`); runtime 1.4
 * lists the family base (`gemini-3.7-flash`) and controls the tier through the
 * thought_level option instead. Prefer the exact SKU; fall back to the base.
 */
function resolveAntigravityWireModel(modelId: string, choices: readonly string[]): string | undefined {
	if (choices.includes(modelId)) return modelId;
	const tier = tierOfModelId(modelId);
	if (tier) {
		const base = modelId.slice(0, -(tier.length + 1));
		if (choices.includes(base)) return base;
	}
	const family = modelId.replace(/-(low|medium|high|minimal|xhigh|max)$/, "");
	return choices.includes(family) ? family : undefined;
}

function tierOfModelId(modelId: string): "low" | "medium" | "high" | undefined {
	const match = /-(low|medium|high)$/.exec(modelId);
	return match ? (match[1] as "low" | "medium" | "high") : undefined;
}

function pickThinkingLevel(
	option: Extract<SessionConfigOption, { type: "select" }>,
	wanted: string | undefined,
): string | undefined {
	const values = option.options.map(o => o.value);
	if (wanted && values.includes(wanted)) return wanted;
	if (wanted === "minimal" || wanted === "low") return values.includes("low") ? "low" : values[0];
	if (wanted === "xhigh" || wanted === "max") return values.includes("high") ? "high" : values[values.length - 1];
	return undefined;
}

/**
 * Warm session: just the new prompt. Cold session (fresh binary process on a
 * resumed omp chat): replay user/assistant text so the agent has context —
 * its own conversation memory starts empty.
 */
function buildPromptBlocks(context: Context, cold: boolean): ContentBlock[] {
	const messages = context.messages;
	const lastUser = findLastUserIndex(messages);
	const start = messages.findLastIndex(message => message.role === "assistant") + 1;
	const reviews: ContentBlock[] = [];
	for (let i = start; i < messages.length; i++) {
		const note = messages[i];
		if ((note.role === "toolResult" || note.role === "developer") && note.subagentResult) {
			const text =
				typeof note.content === "string"
					? note.content
					: note.content
							.filter(p => p.type === "text")
							.map(p => p.text)
							.join("\n");
			if (text.trim()) reviews.push({ type: "text", text: JSON.stringify({ subagentResult: text }) });
			continue;
		}
		if (note.role !== "developer" || !note.advisorReview || note.attribution !== "agent") continue;
		if (typeof note.content === "string") {
			if (note.content.trim()) reviews.push({ type: "text", text: note.content });
		} else {
			for (const part of note.content) {
				if (part.type === "text" && part.text.trim()) reviews.push({ type: "text", text: part.text });
			}
		}
	}
	const reviewOnly = reviews.length > 0 && lastUser < start;
	if (lastUser < 0 && !reviewOnly) {
		throw new AIError.ConfigurationError("Antigravity turn requires a user message.");
	}
	const blocks: ContentBlock[] = [];
	const historyEnd = reviewOnly ? start : lastUser;
	if (cold && hasPriorTurns(messages, historyEnd)) {
		// Replay the user's own words, but omit assistant turns produced by
		// another provider: on `oauth-personal` the agent may see this
		// session's conversation, not a foreign provider's model output.
		// (Per-provider, not per-model: a Gemini SKU switch within
		// `antigravity` still replays its prior turn.)
		let budget = REPLAY_CHAR_BUDGET - REPLAY_NOTE.length;
		const prior: ContentBlock[] = [];
		for (let i = historyEnd - 1; i >= 0 && budget > 0; i--) {
			const message = messages[i];
			if (message.role === "assistant" && message.provider !== ANTIGRAVITY_ACP_PROVIDER_ID) continue;
			const rendered = renderHistoryMessage(message);
			if (!rendered) continue;
			const text = rendered.text.slice(0, budget);
			budget -= rendered.text.length;
			prior.unshift({ type: "text", text });
		}
		blocks.push({ type: "text", text: REPLAY_NOTE });
		blocks.push(...prior);
	}
	blocks.push(...reviews);
	if (reviewOnly) return blocks;
	const current = messages[lastUser];
	if (typeof current.content === "string") {
		blocks.push({ type: "text", text: current.content });
	} else {
		for (const part of current.content) {
			if (part.type === "text") blocks.push({ type: "text", text: part.text });
			else if (part.type === "image") blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
		}
	}
	return blocks;
}

function findLastUserIndex(messages: readonly Message[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "user") return i;
	}
	return -1;
}

function hasPriorTurns(messages: readonly Message[], lastUser: number): boolean {
	return messages.slice(0, lastUser).some(message => message.role === "assistant" || message.role === "user");
}

function renderHistoryMessage(message: Message | undefined): { text: string } | undefined {
	if (!message) return undefined;
	if (message.role === "user") {
		if (typeof message.content === "string") {
			return message.content.trim() ? { text: `User: ${message.content}` } : undefined;
		}
		const text = message.content
			.filter(part => part.type === "text")
			.map(part => (part as TextContent).text)
			.join("\n");
		return text.trim() ? { text: `User: ${text}` } : undefined;
	}
	if (message.role === "assistant") {
		const text = message.content
			.filter(part => part.type === "text")
			.map(part => part.text)
			.join("\n");
		return text.trim() ? { text: `Assistant: ${text}` } : undefined;
	}
	return undefined;
}

function emitText(state: AntigravityAcpStreamState, text: string): void {
	if (!text) return;
	endThinking(state);
	let index = state.activeTextIndex;
	if (index === undefined) {
		state.output.content.push({ type: "text", text: "" });
		index = state.output.content.length - 1;
		state.activeTextIndex = index;
		state.stream.push({ type: "text_start", contentIndex: index, partial: state.output });
	}
	const block = state.output.content[index];
	if (block?.type !== "text") return;
	block.text += text;
	state.stream.push({ type: "text_delta", contentIndex: index, delta: text, partial: state.output });
}

function emitThinking(state: AntigravityAcpStreamState, thinking: string): void {
	if (!thinking) return;
	endText(state);
	let index = state.activeThinkingIndex;
	if (index === undefined) {
		state.output.content.push({ type: "thinking", thinking: "" });
		index = state.output.content.length - 1;
		state.activeThinkingIndex = index;
		state.stream.push({ type: "thinking_start", contentIndex: index, partial: state.output });
	}
	const block = state.output.content[index];
	if (block?.type !== "thinking") return;
	block.thinking += thinking;
	state.stream.push({ type: "thinking_delta", contentIndex: index, delta: thinking, partial: state.output });
}

function endText(state: AntigravityAcpStreamState): void {
	if (state.activeTextIndex === undefined) return;
	const block = state.output.content[state.activeTextIndex];
	if (block?.type === "text") {
		state.stream.push({
			type: "text_end",
			contentIndex: state.activeTextIndex,
			content: block.text,
			partial: state.output,
		});
	}
	state.activeTextIndex = undefined;
}

function endThinking(state: AntigravityAcpStreamState): void {
	if (state.activeThinkingIndex === undefined) return;
	const block = state.output.content[state.activeThinkingIndex];
	if (block?.type === "thinking") {
		state.stream.push({
			type: "thinking_end",
			contentIndex: state.activeThinkingIndex,
			content: block.thinking,
			partial: state.output,
		});
	}
	state.activeThinkingIndex = undefined;
}

function finishStream(
	state: AntigravityAcpStreamState,
	turn: AntigravityAcpTurn,
	reason: "stop" | "length" | "aborted" | "error",
): void {
	endText(state);
	endThinking(state);
	// Every mirrored block needs toolcall_end + a paired result, or the
	// rebuild strips the whole interaction as an unanswered call.
	turn.flushUnfinished();
	state.output.stopReason = reason;
	if (reason === "aborted" || reason === "error") {
		state.stream.push({ type: "error", reason, error: state.output });
		return;
	}
	state.stream.push({ type: "done", reason, message: state.output });
}

function mapStopReason(reason: string): "stop" | "length" {
	return reason === "max_tokens" ? "length" : "stop";
}

function applyUsage(output: AssistantMessage, usage: unknown): void {
	if (usage && typeof usage === "object") {
		const u = usage as {
			inputTokens?: number | null;
			outputTokens?: number | null;
			totalTokens?: number | null;
			cachedReadTokens?: number | null;
			cachedWriteTokens?: number | null;
		};
		const input = u.inputTokens ?? 0;
		const outputTokens = u.outputTokens ?? 0;
		const cacheRead = u.cachedReadTokens ?? 0;
		const cacheWrite = u.cachedWriteTokens ?? 0;
		output.usage = {
			input,
			output: outputTokens,
			cacheRead,
			cacheWrite,
			totalTokens: u.totalTokens ?? input + outputTokens + cacheRead + cacheWrite,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
	}
}

function createAssistantMessage(model: Model<"antigravity-acp">): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

export function antigravityAcpErrorText(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}
