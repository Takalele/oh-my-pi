import { expect, test } from "bun:test";
import { isInteractiveOnly, ownsSessionContext } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { supportsOutputTokenLimit } from "@oh-my-pi/pi-catalog/compat/output-limits";
import { requiresNativeTools, requiresToolFreeHistoryForToolOptOut } from "@oh-my-pi/pi-catalog/compat/tools";
import { getBundledModel, getBundledModels, type GeneratedProvider } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";

function fixture(provider: GeneratedProvider, predicate?: (candidate: Model) => boolean): Model {
	const models = getBundledModels(provider);
	const found = predicate ? models.find(predicate) : models[0];
	if (!found) throw new Error(`missing bundled fixture for ${provider}`);
	return found;
}

test("interactive-only follows the ACP transport, not the provider or model id", () => {
	const model = { provider: "antigravity", id: "gemini-pro-agent" };
	expect(isInteractiveOnly({ ...model, api: "antigravity-acp" })).toBe(true);
	expect(isInteractiveOnly({ ...model, api: "google-generative-ai" })).toBe(false);
	expect(isInteractiveOnly({ provider: "custom", id: "discovered", api: "antigravity-acp" })).toBe(true);
	expect(isInteractiveOnly(fixture("cursor", m => m.api === "cursor-agent"))).toBe(false);
});

test("only the agent transport owns the conversation even for the same Gemini model", () => {
	const model = { provider: "custom", id: "gemini-4-hydrogen" };
	expect(ownsSessionContext({ ...model, api: "antigravity-acp" })).toBe(true);
	expect(ownsSessionContext({ ...model, api: "google-generative-ai" })).toBe(false);
});

test("transports that cannot encode output limits are omitted", () => {
	expect(supportsOutputTokenLimit(fixture("openai-codex", m => m.api === "openai-codex-responses"))).toBe(false);
	expect(supportsOutputTokenLimit(fixture("cursor", m => m.api === "cursor-agent"))).toBe(false);
	expect(supportsOutputTokenLimit(fixture("gitlab-duo-agent"))).toBe(false);
	// Model-level omitMaxOutputTokens still vetoes through the same helper.
	expect(supportsOutputTokenLimit(fixture("ollama-cloud"))).toBe(false);
	// Providers riding encoding-capable apis are unaffected.
	expect(supportsOutputTokenLimit(fixture("gitlab-duo", m => m.api === "anthropic-messages"))).toBe(true);
	expect(supportsOutputTokenLimit(getBundledModel("anthropic", "claude-sonnet-4-6")!)).toBe(true);
});

test("requiresNativeTools marks only cursor-agent transports", () => {
	expect(requiresNativeTools(fixture("cursor", m => m.api === "cursor-agent"))).toBe(true);
	expect(requiresNativeTools(fixture("gitlab-duo", m => m.api === "anthropic-messages"))).toBe(false);
});

test("requiresToolFreeHistoryForToolOptOut marks only bedrock-converse-stream", () => {
	expect(requiresToolFreeHistoryForToolOptOut(fixture("amazon-bedrock", m => m.reasoning))).toBe(true);
	expect(requiresToolFreeHistoryForToolOptOut(getBundledModel("anthropic", "claude-sonnet-4-6")!)).toBe(false);
});
