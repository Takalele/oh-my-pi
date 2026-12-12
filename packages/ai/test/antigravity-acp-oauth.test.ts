import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ANTIGRAVITY_ACP_PATH_ENV } from "@oh-my-pi/pi-utils/antigravity";
import { loginAntigravityAcpHook } from "../src/registry/oauth/antigravity-acp";

it.skipIf(process.platform === "win32")("never authenticates after cancellation during initialize", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-login-"));
	const agent = path.join(dir, "agent.ts");
	const requests = path.join(dir, "requests");
	const previousConfig = process.env.PI_CONFIG_DIR;
	const previousAgent = process.env[ANTIGRAVITY_ACP_PATH_ENV];
	try {
		// stdout is ordered: onAuth cancels before the initialize reply reaches the RPC reader.
		await fs.writeFile(
			agent,
			`#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
for await (const line of console) {
	const { id, method } = JSON.parse(line);
	appendFileSync(${JSON.stringify(requests)}, method + "\\n");
	if (method === "initialize") {
		console.log("https://accounts.google.com/o?redirect_uri=http://127.0.0.1:8791/");
	}
	const result = method === "initialize" ? { protocolVersion: 1, agentCapabilities: {} } : {};
	console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
`,
			{ mode: 0o700 },
		);
		process.env.PI_CONFIG_DIR = dir;
		process.env[ANTIGRAVITY_ACP_PATH_ENV] = agent;
		const controller = new AbortController();
		const login = loginAntigravityAcpHook({ signal: controller.signal, onAuth: () => controller.abort() });
		await expect(login).rejects.toThrow("Antigravity sign-in cancelled.");
		expect(await fs.readFile(requests, "utf8")).toBe("initialize\n");
	} finally {
		if (previousConfig === undefined) delete process.env.PI_CONFIG_DIR;
		else process.env.PI_CONFIG_DIR = previousConfig;
		if (previousAgent === undefined) delete process.env[ANTIGRAVITY_ACP_PATH_ENV];
		else process.env[ANTIGRAVITY_ACP_PATH_ENV] = previousAgent;
		await fs.rm(dir, { recursive: true, force: true });
	}
});
