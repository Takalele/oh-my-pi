import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { ANTIGRAVITY_ACP_PATH_ENV } from "@oh-my-pi/pi-utils/antigravity";
import {
	bundled,
	lastAssistant,
	recordEvents,
	retrySettings,
	turn,
	useRetryFallbackHarness,
} from "./helpers/retry-fallback-harness";
import { withEnv } from "./helpers/Ucodingagen4";

const MODEL = "antigravity/gemini-3.7-flash-high";
const PROMPT = "Summarize the pending changes";
const FAKE = path.join(import.meta.dir, "fixtures", "antigravity-quota-agent.ts");

describe("AgentSession Antigravity quota resume", () => {
	const harness = useRetryFallbackHarness();

	async function quotaTurn(reset: "3 days, 3 hours" | "1 second", optOut = false) {
		const env = {
			PI_CONFIG_DIR: harness.tempDir.path(),
			[ANTIGRAVITY_ACP_PATH_ENV]: FAKE,
			ANTIGRAVITY_FAKE_MODE: reset,
		};
		return withEnv(env, async () => {
			const model = bundled(MODEL);
			harness.authStorage.keys.setRuntime(model.provider, "antigravity-test-key");
			const agent = new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				getApiKey: () => "antigravity-test-key",
				cwd: harness.tempDir.path(),
			});
			const settings = retrySettings(
				{
					"retry.maxDelayMs": 100,
					"retry.maxRetries": 1,
					"retry.modelFallback": false,
					...(optOut ? { "retry.waitForUsageReset": false } : {}),
				},
				{ default: MODEL },
			);
			const session = harness.session({ agent, settings });
			const events = recordEvents(session);
			if (reset === "3 days, 3 hours") {
				session.subscribe(event => {
					if (event.type === "auto_retry_start") session.abortRetry();
				});
			}
			try {
				await withTimeout(turn(session, PROMPT), 5_000, `Antigravity turn stalled (${reset})`);
			} catch (error) {
				session.abortRetry();
				throw error;
			}
			return { session, events };
		});
	}

	it("announces the full 75-hour reset above the normal delay cap and lets the user cancel", async () => {
		const { session, events } = await quotaTurn("3 days, 3 hours");
		expect(events("auto_retry_start")).toEqual([
			expect.objectContaining({
				attempt: 1,
				delayMs: 270_000_000,
				errorMessage:
					"Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 3 days, 3 hours.",
			}),
		]);
		expect(events("auto_retry_end")).toEqual([
			expect.objectContaining({ success: false, finalError: "Retry cancelled" }),
		]);
		expect(session.isRetrying).toBe(false);
	}, 10_000);

	it("keeps the normal delay cap when the user explicitly opts out", async () => {
		const { session, events } = await quotaTurn("3 days, 3 hours", true);
		expect(events("auto_retry_start")).toEqual([]);
		expect(lastAssistant(session)?.stopReason).toBe("error");
	});

	it("automatically resends the original prompt to the same ACP process after a one-second reset", async () => {
		const { session, events } = await quotaTurn("1 second");
		expect(events("auto_retry_start")).toEqual([expect.objectContaining({ attempt: 1, delayMs: 1_000 })]);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: true })]);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: `Recovered: ${PROMPT}` }],
		});
		expect(session.isRetrying).toBe(false);
	}, 10_000);
});
