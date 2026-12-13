import { antigravityAcpProviderSessionStateKey } from "@oh-my-pi/pi-ai/providers/antigravity-acp";
import type { Api, Model, ProviderContext, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { ownsSessionContext } from "@oh-my-pi/pi-catalog/compat/catalog-policy";

/** A session pool can hold other chats and working directories. Never guess from the last entry. */
export function providerContext(
	pool: Map<string, ProviderSessionState>,
	model: Model<Api> | undefined,
	cwd: string,
	sessionId: string | undefined,
): ProviderContext | undefined {
	if (!ownsSessionContext(model)) return undefined;
	return pool.get(antigravityAcpProviderSessionStateKey(cwd, sessionId))?.context;
}
