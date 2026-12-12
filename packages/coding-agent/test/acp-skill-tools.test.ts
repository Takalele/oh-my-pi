import { afterAll, beforeAll, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { acpSkillTools } from "@oh-my-pi/pi-coding-agent/acp-skill-tools";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";

const signal = new AbortController().signal;
let root: string;
let skill: Skill;

beforeAll(async () => {
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "acp-skills-")));
	const baseDir = path.join(root, "demo");
	const filePath = path.join(baseDir, "SKILL.md");
	skill = { name: "plugin/demo", description: "Use demo", source: "test", baseDir, filePath };
	await fs.mkdir(path.join(baseDir, "references"), { recursive: true });
	await fs.writeFile(filePath, "---\nname: demo\ndescription: Use demo\n---\nRead references/doc.md\n");
	await fs.writeFile(path.join(baseDir, "references", "doc.md"), "Example");
	await fs.writeFile(path.join(baseDir, ".private.md"), "Private");
	await fs.writeFile(path.join(root, "outside.md"), "Outside");
	await fs.symlink(path.join(root, "outside.md"), path.join(baseDir, "link.md"));
	await fs.symlink(path.join(baseDir, ".private.md"), path.join(baseDir, "alias.md"));
});

afterAll(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

it("uses only current session skills, including an empty --no-skills registry", async () => {
	let active: Skill[] = [];
	const hidden = new Set<string>();
	const host = acpSkillTools(
		() => active,
		() => hidden,
	);
	expect(host.list()).toEqual([]);
	expect((await host.call("skills_list", {}, signal)).isError).toBe(true);
	active = [skill, { ...skill, name: "manual", hide: true }];
	expect(host.list().map(tool => tool.name)).toEqual(["skills_list", "skills_read"]);
	const listed = await host.call("skills_list", {}, signal);
	expect(listed.content).toEqual([
		{ type: "text", text: JSON.stringify([{ name: "plugin/demo", description: "Use demo" }]) },
	]);
	for (const name of ["manual", "demo", "plugin/demo/references/doc.md", skill.filePath]) {
		expect((await host.call("skills_read", { name }, signal)).isError).toBe(true);
	}
	hidden.add(skill.name);
	expect(host.list()).toEqual([]);
	expect((await host.call("skills_read", { name: skill.name }, signal)).isError).toBe(true);
	hidden.clear();
	active = [];
	expect((await host.call("skills_read", { name: skill.name }, signal)).isError).toBe(true);
});

it("returns instructions without frontmatter and reads bundled text on demand", async () => {
	const host = acpSkillTools(() => [skill]);
	const name = skill.name;
	expect((await host.call("skills_read", { name }, signal)).content).toEqual([
		{ type: "text", text: "Read references/doc.md" },
	]);
	expect((await host.call("skills_read", { name, path: "references/doc.md" }, signal)).content).toEqual([
		{ type: "text", text: "Example" },
	]);
});

it("denies traversal, absolute paths and escaping links even inside the same plugin", async () => {
	for (const containRoot of [undefined, root]) {
		const host = acpSkillTools(() => [{ ...skill, containRoot }]);
		for (const reference of [
			"../outside.md",
			"..\\outside.md",
			"references/../SKILL.md",
			skill.filePath,
			"link.md",
			".private.md",
			"alias.md",
			"references",
			"file:///etc/passwd",
			42,
		]) {
			const result = await host.call("skills_read", { name: skill.name, path: reference }, signal);
			expect(result.isError).toBe(true);
			expect(JSON.stringify(result.content)).not.toContain(root);
		}
	}
});

it("checks containment for the instruction file and the plugin's skill directory", async () => {
	for (const record of [
		{ ...skill, filePath: path.join(skill.baseDir, "link.md") },
		{ ...skill, containRoot: path.join(root, "other-plugin") },
	]) {
		const host = acpSkillTools(() => [record]);
		expect((await host.call("skills_read", { name: skill.name }, signal)).isError).toBe(true);
	}
});
