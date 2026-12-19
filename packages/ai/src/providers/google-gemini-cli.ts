/**
 * Google Gemini CLI provider (Cloud Code Assist).
 * Uses the Cloud Code Assist API endpoint to access Gemini and Claude models.
 */
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { getGeminiCliHeaders } from "@oh-my-pi/pi-catalog/wire/gemini-headers";
import { fetchWithRetry, readSseJson, type SseEventObserver } from "@oh-my-pi/pi-utils";
import { ThinkingInbandScanner } from "../dialect/thinking";
import type { InbandScanEvent } from "../dialect/types";
import * as AIError from "../error";
import type { Api, AssistantMessage, Context, Model, StreamFunction, StreamOptions, ToolCall } from "../types";
import { normalizeSystemPrompts } from "../utils";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { extractGoogleValidationUrl, formatGoogleValidationRequiredMessage } from "../utils/google-validation";
import type { RawHttpRequestDump } from "../utils/http-inspector";
import { armPreResponseTimeout, getStreamFirstEventTimeoutMs, iterateWithIdleTimeout } from "../utils/idle-iterator";
import { notifyProviderResponse } from "../utils/provider-response";
// Refresh is the sole responsibility of AuthStorage (broker-aware, single-flighted);
// the stream provider trusts the access token threaded through `options.apiKey`.
import { prepareAnthropicImageContext } from "./anthropic-images";
import type { Content, FunctionCallingConfigMode, ThinkingConfig } from "./google-shared";
import {
	convertMessages,
	convertTools,
	CONTINUATION_MAX_ATTEMPTS,
	EMPTY_STREAM_BASE_DELAY_MS,
	followGoogleContinuations,
	googleStreamRequestId,
	GoogleTextBlocks,
	type GoogleThinkingLevel,
	hasMeaningfulGoogleContent,
	isThinkingPart,
	MAX_EMPTY_STREAM_RETRIES,
	mapGoogleUsage,
	mapStopReason,
	mapToolChoice,
	nextToolCallId,
	pushToolCallEvents,
	retainThoughtSignature,
} from "./google-shared";

/**
 * Thinking level for Gemini 3 models. Re-exported from `google-shared` so existing
 * `import { GoogleThinkingLevel } from "./google-gemini-cli"` callers keep working.
 */
export type { GoogleThinkingLevel };

function isPlanningLeakPrefix(text: string): boolean {
	const trimmed = text.trimStart();
	if (!trimmed.startsWith("{")) {
		return false;
	}
	const afterBrace = trimmed.slice(1).trimStart();
	if (afterBrace === "") {
		return trimmed.length <= 100;
	}
	if (afterBrace[0] !== '"') {
		return false;
	}
	const nextQuoteIndex = afterBrace.indexOf('"', 1);
	if (nextQuoteIndex === -1) {
		const keyPrefix = afterBrace.slice(1);
		return "thought".startsWith(keyPrefix) && trimmed.length <= 100;
	}
	const key = afterBrace.slice(1, nextQuoteIndex);
	if (key !== "thought") {
		return false;
	}
	const afterKey = afterBrace.slice(nextQuoteIndex + 1).trimStart();
	if (afterKey === "") {
		return trimmed.length <= 100;
	}
	if (afterKey[0] !== ":") {
		return false;
	}
	return true;
}

type BufferedPlanningResult =
	| { kind: "incomplete" }
	| { kind: "plain"; visibleText: string }
	| { kind: "leak"; visibleText: string };

function isPlanningLeakObject(parsed: unknown, toolNames: Set<string>): boolean {
	if (!parsed || typeof parsed !== "object") return false;
	const record = parsed as Record<string, unknown>;
	const hasThought = typeof record.thought === "string";
	const isOmpTool = typeof record.call === "string" && toolNames.has(record.call);
	const hasToolSignature =
		"_i" in record || "paths" in record || "command" in record || ("path" in record && "content" in record);
	return hasThought || isOmpTool || hasToolSignature;
}

function splitLeadingJsonObject(text: string): { prefixLength: number; jsonText: string; rest: string } | undefined {
	const prefixLength = text.length - text.trimStart().length;
	const trimmed = text.slice(prefixLength);
	if (!trimmed.startsWith("{")) return undefined;

	let depth = 0;
	let inString = false;
	let escaped = false;

	for (let index = 0; index < trimmed.length; index += 1) {
		const ch = trimmed[index];
		if (inString) {
			if (escaped) {
				escaped = false;
				continue;
			}
			if (ch === "\\") {
				escaped = true;
				continue;
			}
			if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			continue;
		}
		if (ch === "{") {
			depth += 1;
			continue;
		}
		if (ch !== "}") continue;
		depth -= 1;
		if (depth !== 0) continue;

		const jsonText = trimmed.slice(0, index + 1);
		return {
			prefixLength: prefixLength + index + 1,
			jsonText,
			rest: trimmed.slice(index + 1),
		};
	}

	return undefined;
}

function splitLeadingJsonObjectIgnoringQuotes(
	text: string,
): { prefixLength: number; jsonText: string; rest: string } | undefined {
	const prefixLength = text.length - text.trimStart().length;
	const trimmed = text.slice(prefixLength);
	if (!trimmed.startsWith("{")) return undefined;

	let depth = 0;
	for (let index = 0; index < trimmed.length; index += 1) {
		const ch = trimmed[index];
		if (ch === "{") {
			depth += 1;
		} else if (ch === "}") {
			depth -= 1;
			if (depth === 0) {
				return {
					prefixLength: prefixLength + index + 1,
					jsonText: trimmed.slice(0, index + 1),
					rest: trimmed.slice(index + 1),
				};
			}
		}
	}
	return undefined;
}

function consumePlanningBuffer(text: string, toolNames: Set<string>, isFinal = false): BufferedPlanningResult {
	if (!isPlanningLeakPrefix(text)) {
		return { kind: "plain", visibleText: text };
	}

	// Try standard brace-balanced slicing first (respecting quotes and escapes)
	let leading = splitLeadingJsonObject(text);

	// If standard parsing fails (e.g. due to unescaped quotes), fall back to quote-ignoring brace-balanced slicing
	if (!leading) {
		leading = splitLeadingJsonObjectIgnoringQuotes(text);
	}

	if (!leading) {
		if (isFinal) {
			// At EOF, if the buffer has a leak signature but no closing brace at all, discard the whole buffer.
			const trimmed = text.trim();
			const hasThoughtKey = trimmed.includes('"thought"');
			const hasToolKey = Array.from(toolNames).some(name => trimmed.includes(`"${name}"`));
			const hasToolSignature =
				trimmed.includes('"_i"') ||
				trimmed.includes('"paths"') ||
				trimmed.includes('"command"') ||
				(trimmed.includes('"path"') && trimmed.includes('"content"'));
			if (hasThoughtKey || hasToolKey || hasToolSignature) {
				return { kind: "leak", visibleText: "" };
			}
			return { kind: "plain", visibleText: text };
		}
		return { kind: "incomplete" };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(leading.jsonText);
	} catch {
		// Fallback to substring matching if JSON parsing fails due to unescaped quotes
		const hasThoughtKey = leading.jsonText.includes('"thought"');
		const hasToolKey = Array.from(toolNames).some(name => leading.jsonText.includes(`"${name}"`));
		const hasToolSignature =
			leading.jsonText.includes('"_i"') ||
			leading.jsonText.includes('"paths"') ||
			leading.jsonText.includes('"command"') ||
			(leading.jsonText.includes('"path"') && leading.jsonText.includes('"content"'));
		const isLeak = hasThoughtKey || hasToolKey || hasToolSignature;
		if (isLeak) {
			return { kind: "leak", visibleText: leading.rest };
		}
		// Unparseable leading object is not safe to strip; release it as normal text.
		return { kind: "plain", visibleText: text };
	}

	return isPlanningLeakObject(parsed, toolNames)
		? { kind: "leak", visibleText: leading.rest }
		: { kind: "plain", visibleText: text };
}

export interface GoogleGeminiCliOptions extends StreamOptions {
	/**
	 * Tool selection mode. String forms map directly to Gemini
	 * `FunctionCallingConfigMode`. The object form forces a single named tool —
	 * `mode: "ANY"` is wire-required when `allowedFunctionNames` is set.
	 */
	toolChoice?: "auto" | "none" | "any" | { mode: "ANY"; allowedFunctionNames: [string, ...string[]] };
	/**
	 * Thinking/reasoning configuration.
	 * - Gemini 2.x models: use `budgetTokens` to set the thinking budget
	 * - Gemini 3 models (gemini-3-pro-*, gemini-3-flash-*): use `level` instead
	 *
	 * When using `streamSimple`, this is handled automatically based on the model.
	 */
	thinking?: {
		enabled: boolean;
		/** Thinking budget in tokens. Use for Gemini 2.x models. */
		budgetTokens?: number;
		/** Thinking level. Use for Gemini 3 models (LOW/HIGH for Pro, MINIMAL/LOW/MEDIUM/HIGH for Flash). */
		level?: GoogleThinkingLevel;
		/**
		 * Explicit wire suppression when `enabled` is false. Cloud Code Assist
		 * re-applies the per-id baked server default when thinkingConfig is
		 * omitted, so models with `thinking.suppressWhenOff` must send
		 * `includeThoughts: false` plus a MINIMAL level (or zero budget).
		 */
		suppress?: { level: GoogleThinkingLevel } | { budget: number };
	};
	/** Request that Cloud Code Assist omit human-readable thought summaries while still allowing internal reasoning. */
	hideThinkingSummary?: boolean;
	/**
	 * Upstream wire model id override for collapsed effort-tier variants.
	 * Serialized as `requestModelId ?? model.requestModelId ?? model.id`.
	 */
	requestModelId?: string;
	projectId?: string;
}

const DEFAULT_ENDPOINT = "https://cloudcode-pa.googleapis.com";

// Retry configuration
const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;
const DEFAULT_FIRST_EVENT_TIMEOUT_MS = 300_000;
const FIRST_EVENT_TIMEOUT_ERROR = "Cloud Code Assist stream timed out while waiting for the first event";
const RATE_LIMIT_BUDGET_MS = 5 * 60 * 1000;
const GOOGLE_GEMINI_REFRESH_SKEW_MS = 60_000;

const optionalCredentialString = type("unknown").pipe(raw => {
	const out = type("string")(raw);
	return out instanceof type.errors ? undefined : out;
});

const innerCredentialsSchema = type({
	"token?": optionalCredentialString,
	"projectId?": optionalCredentialString,
	"project_id?": optionalCredentialString,
	"refreshToken?": optionalCredentialString,
	"refresh?": optionalCredentialString,
	"email?": optionalCredentialString,
	"accountId?": optionalCredentialString,
	"expiresAt?": "unknown",
	"expires?": "unknown",
});

const geminiCliCredentialsSchema = type("unknown").pipe(raw => {
	const out = innerCredentialsSchema(raw);
	return out instanceof type.errors ? {} : out;
});

interface ParsedGeminiCliCredentials {
	accessToken: string;
	projectId: string;
	refreshToken?: string;
	expiresAt?: number;
	email?: string;
	accountId?: string;
}

function normalizeExpiryMs(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		return undefined;
	}
	return value < 10_000_000_000 ? value * 1000 : value;
}

export function parseGeminiCliCredentials(apiKeyRaw: string): ParsedGeminiCliCredentials {
	const invalidCredentialsMessage = "Invalid Google Cloud Code Assist credentials. Use /login to re-authenticate.";
	const missingCredentialsMessage =
		"Missing token or projectId in Google Cloud credentials. Use /login to re-authenticate.";

	let rawCredentials: unknown;
	try {
		rawCredentials = JSON.parse(apiKeyRaw);
	} catch {
		throw new AIError.ValidationError(invalidCredentialsMessage);
	}
	const parsed = geminiCliCredentialsSchema(rawCredentials);
	if (parsed instanceof type.errors) {
		throw new AIError.ValidationError(invalidCredentialsMessage);
	}

	const projectId = parsed.projectId ?? parsed.project_id;
	if (parsed.token === undefined || projectId === undefined) {
		throw new AIError.ValidationError(missingCredentialsMessage);
	}

	const refreshToken = parsed.refreshToken ?? parsed.refresh;
	const expiresAt = normalizeExpiryMs(parsed.expiresAt ?? parsed.expires);
	const email = parsed.email && parsed.email.length > 0 ? parsed.email : undefined;
	const accountId = parsed.accountId && parsed.accountId.length > 0 ? parsed.accountId : undefined;

	return {
		accessToken: parsed.token,
		projectId,
		refreshToken,
		expiresAt,
		email,
		accountId,
	};
}

export function shouldRefreshGeminiCliCredentials(expiresAt: number | undefined, nowMs = Date.now()): boolean {
	if (expiresAt === undefined) {
		return false;
	}

	return nowMs + GOOGLE_GEMINI_REFRESH_SKEW_MS >= expiresAt;
}

interface CloudCodeAssistRequest {
	project: string;
	model: string;
	request: {
		contents: Content[];
		systemInstruction?: { role?: string; parts: { text: string }[] };
		generationConfig?: {
			maxOutputTokens?: number;
			temperature?: number;
			topP?: number;
			topK?: number;
			presencePenalty?: number;
			thinkingConfig?: ThinkingConfig;
		};
		tools?: { functionDeclarations: Record<string, unknown>[] }[] | undefined;
		toolConfig?: {
			functionCallingConfig: {
				mode: FunctionCallingConfigMode;
				allowedFunctionNames?: string[];
			};
		};
		/** Resumes a generation Google split into segments (`followGoogleContinuations`). */
		continuationToken?: string;
	};
}

interface CloudCodeAssistResponseChunk {
	response?: {
		candidates?: Array<{
			content?: {
				role: string;
				parts?: Array<{
					text?: string;
					thought?: boolean;
					thoughtSignature?: string;
					functionCall?: {
						name: string;
						args: Record<string, unknown>;
						id?: string;
					};
				}>;
			};
			finishReason?: string;
		}>;
		usageMetadata?: {
			promptTokenCount?: number;
			candidatesTokenCount?: number;
			thoughtsTokenCount?: number;
			totalTokenCount?: number;
			cachedContentTokenCount?: number;
		};
		modelVersion?: string;
		promptFeedback?: { blockReason?: string; blockReasonMessage?: string };
	};
	/** In-band stream failure (quota, internal error) delivered as a final JSON event. */
	error?: { code?: number; message?: string; status?: string; details?: unknown[] };
	traceId?: string;
}

export const streamGoogleGeminiCli: StreamFunction<"google-gemini-cli"> = (
	model: Model<"google-gemini-cli">,
	context: Context,
	options?: GoogleGeminiCliOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();

	(async () => {
		const startTime = performance.now();
		let firstTokenTime: number | undefined;

		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "google-gemini-cli" as Api,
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
		let rawRequestDump: RawHttpRequestDump | undefined;

		try {
			const apiKeyRaw = options?.apiKey;
			if (!apiKeyRaw) {
				throw new AIError.ConfigurationError(
					"Google Cloud Code Assist requires OAuth authentication. Use /login to authenticate.",
				);
			}

			const parsedCredentials = parseGeminiCliCredentials(apiKeyRaw);
			const { accessToken, projectId } = parsedCredentials;
			// AuthStorage already refreshed credentials before threading them
			// here (see {@link oauthRefreshSkewMs}). If the credential lands
			// expired we bail rather than POSTing a stale token; the next call
			// — driven by AuthStorage's invalidate+retry path — will carry a
			// fresh credential.
			if (
				shouldRefreshGeminiCliCredentials(parsedCredentials.expiresAt) &&
				parsedCredentials.expiresAt !== undefined &&
				Date.now() >= parsedCredentials.expiresAt
			) {
				throw new AIError.OAuthError(
					"OAuth token expired before request — please retry; AuthStorage will refresh on the next attempt.",
					{ kind: "token-refresh", provider: model.provider },
				);
			}
			const endpoint = model.baseUrl?.trim() || DEFAULT_ENDPOINT;

			// A host that declares an image contract (Claude behind Cloud Code Assist)
			// rejects oversized images, and a rejected image stays in context, so clamp
			// before building; readers without one take images as sent. The
			// cost is one pass over the context, as on `anthropic-messages`: images
			// already within bounds hit the per-image cache and are not decoded.
			const requestContext =
				model.compat.maxImageDimension !== undefined || model.compat.maxImagePayloadBytes !== undefined
					? (await prepareAnthropicImageContext(context, model)).context
					: context;
			let requestBody = buildRequest(model, requestContext, projectId, options);
			const replacementPayload = await options?.onPayload?.(requestBody, model);
			if (replacementPayload !== undefined) {
				requestBody = replacementPayload as typeof requestBody;
			}
			const requestHeaders = {
				Authorization: `Bearer ${accessToken}`,
				"Content-Type": "application/json",
				Accept: "text/event-stream",
				...getGeminiCliHeaders(model.id),
				...options?.headers,
			};
			const requestBodyJson = JSON.stringify(requestBody);
			rawRequestDump = {
				provider: model.provider,
				api: output.api,
				model: model.id,
				method: "POST",
				body: requestBody,
				headers: requestHeaders,
			};

			// The provider owns the first-event watchdog so a silent successful
			// response can be retried before anything user-visible has streamed.
			// Flash should not inherit the five-minute allowance reserved for cold
			// Pro reasoning starts.
			const firstEventTimeoutMs =
				options?.streamFirstEventTimeoutMs ??
				getStreamFirstEventTimeoutMs(
					undefined,
					model.compat.streamFirstEventTimeoutMs ?? DEFAULT_FIRST_EVENT_TIMEOUT_MS,
				);
			const callerSignal = options?.signal;
			const toolNames = new Set(context.tools?.map(t => t.name) ?? []);
			const isFlashLeakModel = model.compat.flashStreamLeakWorkaround;

			let started = false;
			// The `start` event is emitted at most once per stream, at the first
			// streamed delta.
			let sawFinishReason = false;
			const ensureStarted = () => {
				if (!started) {
					if (!firstTokenTime) firstTokenTime = performance.now();
					stream.push({ type: "start", partial: output });
					started = true;
				}
			};

			const resetOutput = () => {
				output.content = [];
				output.usage = {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				};
				output.stopReason = "stop";
				output.errorMessage = undefined;
				output.timestamp = Date.now();
				sawFinishReason = false;
			};

			const streamResponse = async (
				activeResponse: Response,
				streamUrl: string,
			): Promise<{ meaningful: boolean; strippedPlanningLeak: boolean }> => {
				// Headers already passed the status check. Tell observers before the body
				// is read; the pre-response watchdog was cleared by the caller.
				await notifyProviderResponse(options, activeResponse, model, googleStreamRequestId(activeResponse));
				if (!activeResponse.body) {
					throw new AIError.ProviderResponseError("No response body", {
						provider: model.provider,
						kind: "empty-body",
					});
				}

				const textBlocks = new GoogleTextBlocks(output, stream, "verbatim", ensureStarted);
				const blocks = output.content;
				const blockIndex = () => blocks.length - 1;
				const visibleTextHealing = new ThinkingInbandScanner();

				// Reply text passes two holding stages before it reaches `textBlocks`: the
				// planning-leak buffer (flash models) and markup healing. Anything that ends
				// a run of reply text must settle both first, or the next block lands ahead
				// of text that streamed before it.
				let isBuffering = false;
				let textBuffer = "";
				let bufferedTextSignature: string | undefined;
				let strippedPlanningLeak = false;

				const emitHealingEvent = (event: InbandScanEvent, thoughtSignature?: string): void => {
					if (event.type === "text") {
						if (event.text) textBlocks.appendText(event.text, thoughtSignature);
					} else if (event.type === "thinkingDelta") {
						if (event.delta) textBlocks.appendThinking(event.delta);
					}
				};

				const feedVisibleText = (delta: string, thoughtSignature?: string): void => {
					for (const event of visibleTextHealing.feed(delta)) {
						emitHealingEvent(event, thoughtSignature);
					}
				};

				const flushVisibleText = (): void => {
					for (const event of visibleTextHealing.flush()) {
						emitHealingEvent(event);
					}
				};

				// Lands all held reply text; the signature the buffered text carried signs where it landed.
				const settleVisibleText = (): void => {
					const signature = bufferedTextSignature;
					if (isBuffering) {
						const buffered = consumePlanningBuffer(textBuffer, toolNames, true);
						isBuffering = false;
						textBuffer = "";
						bufferedTextSignature = undefined;
						if (buffered.kind === "leak") strippedPlanningLeak = true;
						if (buffered.kind !== "incomplete") feedVisibleText(buffered.visibleText);
					}
					flushVisibleText();
					if (signature) textBlocks.sign(signature, false);
				};

				// An unmarked signature-only part signs the reply text before it, which may still be held.
				const signVisibleText = (thoughtSignature: string): void => {
					if (isBuffering) {
						bufferedTextSignature = retainThoughtSignature(bufferedTextSignature, thoughtSignature);
						return;
					}
					flushVisibleText();
					textBlocks.sign(thoughtSignature, false);
				};

				const responseAbortController = new AbortController();
				const responseSignal = options?.signal
					? AbortSignal.any([options.signal, responseAbortController.signal])
					: responseAbortController.signal;
				const onSseEvent = options?.onSseEvent;
				// Attach the observer only when a diagnostic listener exists: any
				// observer turns on per-line raw capture in `readSseJson`.
				const sseObserver: SseEventObserver | undefined = onSseEvent
					? event => onSseEvent({ event: event.event, data: event.data, raw: [...event.raw] }, model)
					: undefined;
				const resumeSegment = async (continuationToken: string) => {
					// Same transport contract as the initial POST (retry schedule, no absolute
					// fetch timeout that would cut off a segment still decoding), with
					// `CONTINUATION_MAX_ATTEMPTS` and a pre-response watchdog per attempt,
					// cleared once headers arrive.
					let clearWatchdog: (() => void) | undefined;
					let resumed: Response;
					try {
						resumed = await fetchWithRetry(streamUrl, {
							method: "POST",
							headers: requestHeaders,
							body: JSON.stringify({ ...requestBody, request: { ...requestBody.request, continuationToken } }),
							signal: responseSignal,
							prepareInit: () => {
								clearWatchdog?.();
								const watchdog = armPreResponseTimeout(responseSignal, firstEventTimeoutMs);
								clearWatchdog = watchdog.clear;
								return { signal: watchdog.signal };
							},
							maxAttempts: CONTINUATION_MAX_ATTEMPTS,
							defaultDelayMs: attempt => BASE_DELAY_MS * 2 ** attempt,
							maxDelayMs: options?.maxRetryDelayMs ?? RATE_LIMIT_BUDGET_MS,
							fetch: options?.fetch,
							timeout: false,
						});
						if (!resumed.ok || !resumed.body) {
							const errorText = await resumed.text();
							throw new AIError.GeminiCliApiError(
								`Cloud Code Assist API error (${resumed.status}) resuming a long generation: ${errorText}`,
								resumed.status,
								{ headers: resumed.headers },
							);
						}
					} finally {
						clearWatchdog?.();
					}
					await notifyProviderResponse(options, resumed, model, googleStreamRequestId(resumed));
					return readSseJson<CloudCodeAssistResponseChunk>(resumed.body, responseSignal, sseObserver);
				};
				const chunks = iterateWithIdleTimeout(
					followGoogleContinuations(
						readSseJson<CloudCodeAssistResponseChunk>(activeResponse.body, responseSignal, sseObserver),
						chunk => chunk.response,
						resumeSegment,
					),
					{
						firstItemTimeoutMs: firstEventTimeoutMs,
						errorMessage: FIRST_EVENT_TIMEOUT_ERROR,
						firstItemErrorMessage: FIRST_EVENT_TIMEOUT_ERROR,
						onFirstItemTimeout: () =>
							responseAbortController.abort(new AIError.StreamTimeoutError(FIRST_EVENT_TIMEOUT_ERROR)),
						abortSignal: options?.signal,
					},
				);
				for await (const chunk of chunks) {
					if (chunk.error) {
						const detail =
							chunk.error.message && chunk.error.status
								? `${chunk.error.message} (${chunk.error.status})`
								: chunk.error.message || chunk.error.status || "unknown error";
						const residue =
							Array.isArray(chunk.error.details) && chunk.error.details.length > 0
								? ` ${JSON.stringify({ error: { status: chunk.error.status, details: chunk.error.details } })}`
								: "";
						const message = `Cloud Code Assist stream error: ${detail}${residue}`;
						throw typeof chunk.error.code === "number" && chunk.error.code >= 400
							? new AIError.GeminiCliApiError(message, chunk.error.code)
							: new AIError.ProviderResponseError(message, { provider: model.provider, kind: "runtime" });
					}
					const responseData = chunk.response;
					if (!responseData) continue;
					if (!responseData.candidates?.length && responseData.promptFeedback?.blockReason) {
						const detail = responseData.promptFeedback.blockReasonMessage;
						throw new AIError.ProviderResponseError(
							`Request blocked by Google (${responseData.promptFeedback.blockReason})${detail ? `: ${detail}` : ""}`,
							{ provider: model.provider, kind: "content-blocked" },
						);
					}

					const candidate = responseData.candidates?.[0];
					if (candidate?.content?.parts) {
						for (const part of candidate.content.parts) {
							const { text, thoughtSignature } = part;
							// A signature-only part carries no text, only a `thoughtSignature`.
							const signatureOnly = text === "" && !part.functionCall ? thoughtSignature : undefined;
							if (isThinkingPart(part)) {
								if (text || signatureOnly) {
									settleVisibleText();
									textBlocks.push(part);
								}
							} else if (text) {
								if (isBuffering) {
									textBuffer += text;
									bufferedTextSignature = retainThoughtSignature(bufferedTextSignature, thoughtSignature);
								} else if (isFlashLeakModel && text.trimStart().startsWith("{")) {
									isBuffering = true;
									textBuffer = text;
									bufferedTextSignature = thoughtSignature;
								} else {
									feedVisibleText(text, thoughtSignature);
								}

								if (isBuffering) {
									const buffered = consumePlanningBuffer(textBuffer, toolNames);
									if (buffered.kind !== "incomplete") {
										if (buffered.kind === "leak") strippedPlanningLeak = true;
										const visibleSignature = bufferedTextSignature;
										isBuffering = false;
										textBuffer = "";
										bufferedTextSignature = undefined;
										feedVisibleText(buffered.visibleText, visibleSignature);
									}
								}
							} else if (signatureOnly) {
								signVisibleText(signatureOnly);
							}

							if (part.functionCall) {
								// Text still buffered here is the planning leak that precedes the call.
								flushVisibleText();
								textBlocks.close();
								isBuffering = false;
								textBuffer = "";
								bufferedTextSignature = undefined;
								const providedId = part.functionCall.id;
								const needsNewId =
									!providedId || output.content.some(b => b.type === "toolCall" && b.id === providedId);
								const toolCallId = needsNewId ? nextToolCallId(part.functionCall.name || "tool") : providedId;

								const toolCall: ToolCall = {
									type: "toolCall",
									id: toolCallId,
									name: part.functionCall.name || "",
									arguments: (part.functionCall.args ?? {}) as Record<string, unknown>,
									...(part.thoughtSignature && { thoughtSignature: part.thoughtSignature }),
								};

								output.content.push(toolCall);
								ensureStarted();
								pushToolCallEvents(toolCall, blockIndex(), output, stream);
							}
						}
					}

					if (candidate?.finishReason) {
						sawFinishReason = true;
						// Cloud Code Assist can send reasons outside the public Gemini enum.
						const reason = candidate.finishReason;
						const mapped =
							reason === "STOP" || reason === "MAX_TOKENS" || reason === "CONTINUATION"
								? mapStopReason(reason)
								: "error";
						// Only let a trailing tool call upgrade benign finishes; error finishes
						// (SAFETY, MALFORMED_FUNCTION_CALL, ...) must surface even with tool calls present.
						if ((mapped === "stop" || mapped === "length") && output.content.some(b => b.type === "toolCall")) {
							output.stopReason = "toolUse";
						} else {
							output.stopReason = mapped;
							if (mapped === "error") {
								output.errorMessage = `Generation failed with finish reason: ${candidate.finishReason}`;
							}
						}
					}

					if (responseData.usageMetadata) {
						output.usage = mapGoogleUsage(responseData.usageMetadata);
						calculateCost(model, output.usage, output.timestamp);
					}
				}

				settleVisibleText();
				textBlocks.close();

				return {
					meaningful: hasMeaningfulGoogleContent(output),
					strippedPlanningLeak,
				};
			};

			let receivedContent = false;
			const hasThinkingOutput = () =>
				output.content.some(
					block =>
						block.type === "thinking" && (block.thinking.trim().length > 0 || Boolean(block.thinkingSignature)),
				);

			const streamUrl = `${endpoint}/v1internal:streamGenerateContent?alt=sse`;

			// Arm a pre-response (TTFT) timer, cleared the instant headers arrive
			// so it never aborts the actively streaming body — an absolute
			// `AbortSignal.timeout` would (issue #2422).
			const watchdog = armPreResponseTimeout(callerSignal, firstEventTimeoutMs);
			let response: Response;
			try {
				response = await fetchWithRetry(() => streamUrl, {
					method: "POST",
					headers: requestHeaders,
					body: requestBodyJson,
					signal: watchdog.signal,
					maxAttempts: MAX_RETRIES + 1,
					defaultDelayMs: attempt => BASE_DELAY_MS * 2 ** attempt,
					maxDelayMs: options?.maxRetryDelayMs ?? RATE_LIMIT_BUDGET_MS,
					fetch: options?.fetch,
					timeout: false,
				});
			} finally {
				watchdog.clear();
			}

			if (!response.ok) {
				const errorText = await response.text();
				const validationUrl = extractGoogleValidationUrl(errorText);
				const errorMessage = validationUrl
					? formatGoogleValidationRequiredMessage(validationUrl, "retry your request", parsedCredentials.email)
					: errorText;
				throw new AIError.GeminiCliApiError(
					`Cloud Code Assist API error (${response.status}): ${errorMessage}`,
					response.status,
					{ headers: response.headers },
				);
			}

			const requestUrl = response.url;
			let currentResponse = response;

			for (let emptyAttempt = 0; emptyAttempt <= MAX_EMPTY_STREAM_RETRIES; emptyAttempt++) {
				if (options?.signal?.aborted) {
					throw new AIError.AbortError("Request was aborted");
				}

				if (emptyAttempt > 0) {
					const backoffMs = EMPTY_STREAM_BASE_DELAY_MS * 2 ** (emptyAttempt - 1);
					try {
						await scheduler.wait(backoffMs, { signal: options?.signal });
					} catch {
						throw new AIError.AbortError("Request was aborted");
					}

					if (!requestUrl) {
						throw new AIError.ConfigurationError("Missing request URL");
					}

					currentResponse = await (options?.fetch ?? fetch)(requestUrl, {
						method: "POST",
						headers: requestHeaders,
						body: requestBodyJson,
						signal: options?.signal,
					});

					if (!currentResponse.ok) {
						const retryErrorText = await currentResponse.text();
						throw new AIError.GeminiCliApiError(
							`Cloud Code Assist API error (${currentResponse.status}): ${retryErrorText}`,
							currentResponse.status,
							{ headers: currentResponse.headers },
						);
					}
				}

				const streamed = await streamResponse(currentResponse, streamUrl);
				// Eventless silence ends the retry loop; Advisor mode may accept it, while
				// normal sessions surface it to final-output recovery. Once thinking has
				// streamed the response is committed downstream.
				const thoughtOnly = hasThinkingOutput();
				const acceptedSilence = options?.acceptEmptyResponse === true && !streamed.strippedPlanningLeak;
				if (output.stopReason !== "stop" || streamed.meaningful || acceptedSilence) {
					receivedContent = streamed.meaningful || acceptedSilence;
					break;
				}

				// A thought-only STOP is a complete provider response, not a
				// transiently empty transport. Replaying the identical request
				// burns another full reasoning pass; let session recovery add
				// an explicit final-output reminder instead.
				if (thoughtOnly) break;

				if (emptyAttempt < MAX_EMPTY_STREAM_RETRIES) {
					resetOutput();
				}
			}

			if (output.stopReason === "aborted" || output.stopReason === "error") {
				throw new AIError.ProviderResponseError(output.errorMessage ?? "An unknown error occurred", {
					provider: model.provider,
					kind: "output",
				});
			}

			if (!receivedContent) {
				const thoughtOnly = hasThinkingOutput();
				throw new AIError.ProviderResponseError(
					thoughtOnly
						? "Cloud Code Assist API returned a thought-only response without final output"
						: "Cloud Code Assist API returned an empty response",
					{
						provider: model.provider,
						kind: thoughtOnly ? "empty-output" : "empty-body",
					},
				);
			}

			if (options?.signal?.aborted) {
				throw new AIError.AbortError("Request was aborted");
			}

			if (!sawFinishReason) {
				throw new AIError.ProviderResponseError(
					"Cloud Code Assist stream ended without a finish reason (connection dropped or response truncated)",
					{ provider: model.provider, kind: "incomplete-stream" },
				);
			}

			output.duration = performance.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			const result = await AIError.finalize(error, { api: model.api, signal: options?.signal, rawRequestDump });
			output.stopReason = result.stopReason;
			output.errorStatus = result.status;
			output.errorId = result.id;
			output.errorMessage = result.message;
			output.duration = performance.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
};

export function buildRequest(
	model: Model<"google-gemini-cli">,
	context: Context,
	projectId: string,
	options: GoogleGeminiCliOptions = {},
): CloudCodeAssistRequest {
	const systemPrompts = normalizeSystemPrompts(context.systemPrompt);
	const contents = convertMessages(model, context);
	const generationConfig: CloudCodeAssistRequest["request"]["generationConfig"] = {};
	if (options.temperature !== undefined) {
		generationConfig.temperature = options.temperature;
	}
	if (options.maxTokens !== undefined) {
		generationConfig.maxOutputTokens = options.maxTokens;
	}
	if (options.topP !== undefined) {
		generationConfig.topP = options.topP;
	}
	if (options.topK !== undefined) {
		generationConfig.topK = options.topK;
	}
	if (options.presencePenalty !== undefined) {
		generationConfig.presencePenalty = options.presencePenalty;
	}

	// Thinking config
	if (options.thinking?.enabled && model.reasoning) {
		generationConfig.thinkingConfig = {
			includeThoughts: !options.hideThinkingSummary,
		};
		// Gemini 3 models use thinkingLevel, older models use thinkingBudget
		if (options.thinking.level !== undefined) {
			// Cast to any since our GoogleThinkingLevel mirrors Google's ThinkingLevel enum values
			generationConfig.thinkingConfig.thinkingLevel = options.thinking.level as any;
		} else if (options.thinking.budgetTokens !== undefined) {
			generationConfig.thinkingConfig.thinkingBudget = options.thinking.budgetTokens;
		}
	} else if (options.thinking?.suppress && model.reasoning) {
		// Explicit off: omitting thinkingConfig re-applies the per-id baked
		// server default (the model silently thinks and bills the tokens).
		const suppress = options.thinking.suppress;
		generationConfig.thinkingConfig = { includeThoughts: false };
		if ("level" in suppress) {
			// Cast to any since our GoogleThinkingLevel mirrors Google's ThinkingLevel enum values
			generationConfig.thinkingConfig.thinkingLevel = suppress.level as any;
		} else {
			generationConfig.thinkingConfig.thinkingBudget = suppress.budget;
		}
	}

	const request: CloudCodeAssistRequest["request"] = {
		contents,
	};

	// System instruction is an object with parts, not a plain string.
	if (systemPrompts.length > 0) {
		request.systemInstruction = {
			parts: systemPrompts.map(text => ({ text })),
		};
	}

	if (context.tools && context.tools.length > 0) {
		const convertedTools = convertTools(context.tools, model);
		request.tools = convertedTools;
		if (options.toolChoice) {
			const choice = options.toolChoice;
			if (typeof choice === "string") {
				const mode = mapToolChoice(choice);
				if (mode !== "AUTO") {
					request.toolConfig = {
						functionCallingConfig: { mode },
					};
				}
			} else {
				request.toolConfig = {
					functionCallingConfig: {
						mode: "ANY",
						allowedFunctionNames: [...choice.allowedFunctionNames],
					},
				};
			}
		}
	}

	const wireModelId = options.requestModelId ?? model.requestModelId ?? model.id;

	if (Object.keys(generationConfig).length > 0) {
		request.generationConfig = generationConfig;
	}

	return {
		project: projectId,
		model: wireModelId,
		request,
	};
}
