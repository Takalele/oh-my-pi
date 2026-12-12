import { expect, test } from "bun:test";
import { startAcpMcpBridge } from "../src/providers/antigravity-acp-mcp";
import type { AcpToolHost } from "../src/types";

const tool = { name: "read", description: "Read", inputSchema: { type: "object" } };
const call = { jsonrpc: "2.0", id: 0, method: "tools/call", params: { name: tool.name, arguments: { path: "a" } } };
const list = { jsonrpc: "2.0", id: "list", method: "tools/list" };

function fixture() {
	const calls: string[] = [];
	const state: { host?: AcpToolHost; turn?: AbortController } = {
		host: {
			list: () => [tool],
			async call(name) {
				calls.push(name);
				throw new Error("private error");
			},
			confirm: async () => false,
		},
	};
	const bridge = startAcpMcpBridge(
		() => state.host,
		() => state.turn?.signal,
	);
	const { server } = bridge;
	if (server.type !== "http") throw new Error("Expected HTTP bridge");
	const headers = new Headers({ "content-type": "application/json" });
	for (const { name, value } of server.headers) headers.set(name, value);
	const post = (body: unknown, auth = headers) =>
		fetch(server.url, {
			method: "POST",
			headers: auth,
			body: typeof body === "string" ? body : JSON.stringify(body),
		});
	const rpc = async (body: unknown) => (await post(body)).json();
	return { state, calls, server, headers, post, rpc, close: bridge.close, [Symbol.dispose]: bridge.close };
}

test("only the session bearer header grants access", async () => {
	using a = fixture();
	using b = fixture();
	a.state.turn = new AbortController();
	expect(a.server.name).toBe("omp");
	expect(a.server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
	expect(a.headers.get("authorization")).toMatch(/^Bearer \S+$/);
	expect((await a.post(list, new Headers())).status).toBe(401);
	expect((await a.post(call, b.headers)).status).toBe(401);
	expect(a.calls).toEqual([]);
});

test("startup discovery needs no turn or handshake; idle and aborted calls fail closed", async () => {
	using f = fixture();
	expect(await f.rpc(list)).toEqual({ jsonrpc: "2.0", id: "list", result: { tools: [tool] } });
	expect(await f.rpc({ ...list, method: "server/discover" })).toMatchObject({ error: { code: -32601 } });
	const params = { protocolVersion: "2025-06-18" };
	expect(await f.rpc({ ...list, method: "initialize", params })).toMatchObject({
		result: { ...params, capabilities: { tools: {} }, serverInfo: { name: "omp" } },
	});
	const ack = await f.post({ jsonrpc: "2.0", method: "notifications/initialized" });
	expect(ack.status).toBe(202);
	expect(await ack.text()).toBe("");
	expect(await f.rpc(call)).toHaveProperty("error");
	f.state.turn = new AbortController();
	f.state.turn.abort();
	expect(await f.rpc(call)).toHaveProperty("error");
	expect(f.calls).toEqual([]);
});

test("uses live host and returns only MCP content and error status", async () => {
	using f = fixture();
	f.state.turn = new AbortController();
	const failed = await f.rpc(call);
	expect(failed).toMatchObject({ result: { isError: true } });
	expect(JSON.stringify(failed)).not.toContain("private error");
	const image = { type: "image" as const, data: "YQ==", mimeType: "image/png" };
	const updated = { ...tool, description: "Updated" };
	const received: unknown[] = [];
	f.state.host = {
		list: () => [updated],
		async call(name, args) {
			received.push({ name, arguments: args });
			return {
				content: [
					{ ...image, url: "private" },
					{ type: "text", text: "ok", textSignature: "private" },
				],
			};
		},
		confirm: async () => false,
	};
	expect(await f.rpc(list)).toMatchObject({ result: { tools: [updated] } });
	expect(await f.rpc(call)).toEqual({
		jsonrpc: "2.0",
		id: 0,
		result: { content: [image, { type: "text", text: "ok" }] },
	});
	expect(received).toEqual([call.params]);
	delete f.state.host;
	expect(await f.rpc(call)).toHaveProperty("error");
});

test("invalid envelopes, notifications and malformed arguments cannot execute", async () => {
	using f = fixture();
	f.state.turn = new AbortController();
	expect(await f.rpc("{")).toMatchObject({ error: { code: -32700 } });
	for (const body of [null, [call], { ...call, jsonrpc: "1.0" }, { ...call, id: null }, { ...call, result: {} }]) {
		expect(await f.rpc(body)).toMatchObject({ error: { code: -32600 } });
	}
	for (const params of [null, [], {}, { name: "unknown" }, { name: tool.name, arguments: [] }]) {
		expect(await f.rpc({ ...call, params })).toMatchObject({ error: { code: -32602 } });
	}
	expect((await f.post({ ...call, id: undefined })).status).toBe(202);
	expect(f.calls).toEqual([]);
});

test("a request cannot acquire a replacement turn while reading the body", async () => {
	using f = fixture();
	const first = new AbortController();
	const next = new AbortController();
	let current = first;
	Object.defineProperty(f.state, "turn", {
		get() {
			const previous = current;
			queueMicrotask(() => {
				current = next;
			});
			return previous;
		},
	});
	expect(await f.rpc(call)).toHaveProperty("error");
	expect(f.calls).toEqual([]);
});

for (const reason of ["notification", "turn", "close"]) {
	test(`cancels pending work on ${reason} and releases the request ID`, async () => {
		using f = fixture();
		f.state.turn = new AbortController();
		const started = Promise.withResolvers<AbortSignal>();
		const original = f.state.host;
		if (!original) throw new Error("Missing host");
		f.state.host = {
			...original,
			call(_name, _args, signal) {
				started.resolve(signal);
				return new Promise<never>(() => {});
			},
		};
		const response = f.post(call).catch(() => undefined);
		const signal = await started.promise;
		if (reason === "close") {
			f.close();
			expect(signal.aborted).toBe(true);
			await response;
			await expect(f.post(list)).rejects.toThrow();
			return;
		}
		if (reason === "turn") f.state.turn.abort();
		else {
			const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 0 } };
			await f.post({ ...cancel, params: { requestId: "0" } });
			expect(signal.aborted).toBe(false);
			expect((await f.post(cancel)).status).toBe(202);
			expect(f.state.turn.signal.aborted).toBe(false);
		}
		expect(await (await response)?.json()).toMatchObject({ error: { code: -32800 } });
		expect(signal.aborted).toBe(true);
		f.state.host = original;
		f.state.turn = new AbortController();
		await f.rpc(call);
		expect(f.calls).toEqual([tool.name]);
	});
}
