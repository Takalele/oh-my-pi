import { describe, expect, it, vi } from "bun:test";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { antigravityAcpProviderSessionStateKey } from "@oh-my-pi/pi-ai/providers/antigravity-acp";
import {
	COMPACTION_CHECK_NONE,
	SessionMaintenance,
	type SessionMaintenanceHost,
} from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { assistantMessage, sonnet, userMessage, useSessionHarness } from "./helpers/agent-session-8";
import { acpSlash } from "./helpers/codingagen-29";

const model = (): Model => ({ ...sonnet(), provider: "antigravity", api: "antigravity-acp", contextWindow: 100 });

describe("provider-owned context", () => {
	const harness = useSessionHarness();

	function setup() {
		const messages = [userMessage("Keep this"), assistantMessage()];
		const { session, sessionManager, agent } = harness.create({ model: model(), messages });
		for (const message of messages) sessionManager.appendMessage(message);
		const entries = structuredClone(sessionManager.getEntries());
		const history = structuredClone(agent.state.messages);
		const compact = vi.fn(async (_signal?: AbortSignal) => {});
		const context = { canCompact: true, compact, usage: { used: 95, size: 100 } };
		const key = antigravityAcpProviderSessionStateKey(sessionManager.getCwd(), session.sessionId);
		const close = vi.fn();
		session.providerSessionState.set(key, { context, close });
		const unchanged = () => {
			expect(sessionManager.getEntries()).toEqual(entries);
			expect(agent.state.messages).toEqual(history);
			expect(session.isCompacting).toBe(false);
			expect(close).not.toHaveBeenCalled();
		};
		return { session, context, key, unchanged };
	}

	it("sends plain /compact to the live session without a local summary or estimated savings", async () => {
		const { session, context, unchanged } = setup();
		const events: string[] = [];
		session.subscribe(event => {
			events.push(event.type);
		});
		const h = acpSlash(session);
		expect(await h.run("/compact")).toEqual({ consumed: true });
		expect(h.printed()).toBe("Compacted.");
		expect(context.compact).toHaveBeenCalledTimes(1);
		expect(events).toContain("manual_compaction_end");
		unchanged();
	});

	it("never borrows another session's capability or falls back to local compaction", async () => {
		const { session, context, key, unchanged } = setup();
		session.providerSessionState.set(`${key}-other`, { context: { ...context }, close() {} });
		context.canCompact = false;
		const h = acpSlash(session);
		expect(await h.run("/compact")).toEqual({ consumed: true, failed: true });
		expect(h.printed()).toContain("unsupported");
		session.providerSessionState.delete(key);
		await expect(session.compact()).rejects.toThrow("unsupported");
		expect(context.compact).not.toHaveBeenCalled();
		unchanged();
	});

	it("rejects local modes and propagates provider errors without retrying", async () => {
		const { session, context, unchanged } = setup();
		await expect(session.compact(undefined, { mode: "shake" })).rejects.toThrow("without a mode");
		await expect(session.compact("keep notes")).rejects.toThrow("focus");
		await expect(session.shake("images")).rejects.toThrow("unsupported");
		context.compact.mockRejectedValue(new Error("provider failed"));
		await expect(session.compact()).rejects.toThrow("provider failed");
		expect(context.compact).toHaveBeenCalledTimes(1);
		unchanged();
	});

	it("serializes manual compaction and forwards cancellation to the provider", async () => {
		const { session, context, unchanged } = setup();
		const started = Promise.withResolvers<void>();
		const operation = Promise.withResolvers<void>();
		context.compact.mockImplementation(signal => {
			signal?.addEventListener("abort", () => operation.reject(signal.reason), { once: true });
			started.resolve();
			return operation.promise;
		});
		const pending = session.compact();
		await started.promise;
		await expect(session.compact()).rejects.toThrow("already in progress");
		session.abortCompaction();
		await expect(pending).rejects.toBeInstanceOf(CompactionCancelledError);
		unchanged();
	});

	it("bypasses local maintenance before reading history, selecting summaries or attempting recovery", async () => {
		const active = model();
		// No local history, settings, or provider operations should be needed to decide this.
		const maintenance = new SessionMaintenance({ model: () => active } as SessionMaintenanceHost);
		const failure = assistantMessage("", {
			provider: active.provider,
			api: active.api,
			model: active.id,
			stopReason: "error",
			errorMessage: "context length exceeded",
		});
		const messages = [failure];
		expect(maintenance.autoCompactionEnabled).toBe(false);
		expect(maintenance.getPendingColdCompaction()).toBeUndefined();
		await maintenance.runIdleCompaction({ methods: ["shake"] });
		await maintenance.runPrePromptCompactionIfNeeded(messages, { isUserTurn: true });
		await maintenance.maintainContextMidRun(messages, undefined, undefined);
		expect(await maintenance.checkCompaction(failure)).toBe(COMPACTION_CHECK_NONE);
		for (const reason of ["idle", "threshold", "overflow", "incomplete"] as const) {
			expect(await maintenance.runAutoCompaction(reason, true)).toBe(COMPACTION_CHECK_NONE);
		}
		expect(await maintenance.shakeForRequestBodyReadTimeout(1)).toBe(false);
		maintenance.maybeStartSpeculativeCompaction(99, 100);
		expect(maintenance.speculationState).toBe("idle");
		expect(maintenance.deferThresholdCompactionToSpeculation(99, 100)).toBe(false);
		expect(maintenance.bridgeCompactionEstimate(99)).toBeUndefined();
		expect(maintenance.resolveCompactionModelCandidates(active, [sonnet()])).toEqual([]);
		await maintenance.renderArchiveForModel(messages);
		expect(await maintenance.messagesForModel(messages, active)).toBe(messages);
		expect(messages).toEqual([failure]);
	});
});
