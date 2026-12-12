import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AcpToolHost } from "@oh-my-pi/pi-ai";
import { pathIsWithinLexical } from "@oh-my-pi/pi-utils";
import { resolveContainedPath } from "./discovery/contained-path";
import { isSkillListed, loadSkillPromptBody, type Skill } from "./extensibility/skills";
import { validateRelativePath } from "./internal-urls/filesystem-resource";

const tools = [
	{
		name: "skills_list",
		description: "List available OMP skills by name and description. Use skills_read for instructions.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
	{
		name: "skills_read",
		description: "Read an OMP skill by exact name from skills_list. Omit path for instructions.",
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string", minLength: 1 },
				path: { type: "string", description: "Bundled .md or .txt reference, e.g. references/usage.md" },
			},
			required: ["name"],
			additionalProperties: false,
		},
	},
];

function isReference(file: string): boolean {
	if (!/\.(md|txt)$/i.test(file) || file.includes(":")) return false;
	return !file.split(/[\\/]/).some(part => (part !== "." && part.startsWith(".")) || /^skill\.md$/i.test(part));
}

// The general skill:// reader can rediscover skills or fall back to MCP. This bridge only
// serves the selected session record, bounded by the skill even within a larger plugin.
async function readSkill(skill: Skill, reference: string | undefined): Promise<string | undefined> {
	const instructions = reference === undefined || reference === "SKILL.md";
	const relative = instructions ? path.relative(skill.baseDir, skill.filePath) : reference;
	validateRelativePath(relative, "skill");
	if (!instructions && !isReference(relative)) return undefined;
	const root = await fs.realpath(skill.baseDir);
	if (skill.containRoot && !pathIsWithinLexical(skill.containRoot, root)) return undefined;
	const target = await resolveContainedPath(root, path.resolve(root, relative));
	if (target.status !== "ok") return undefined;
	const filePath = target.realPath;
	if (!instructions && !isReference(path.relative(root, filePath))) return undefined;
	const stat = await fs.stat(filePath);
	if (!stat.isFile() || stat.size > 1024 * 1024) return undefined;
	if (instructions) return loadSkillPromptBody({ filePath, pluginRoot: skill.pluginRoot });
	const text = await Bun.file(filePath).text();
	return text.includes("\0") ? undefined : text;
}

function failure(text: string) {
	return { isError: true, content: [{ type: "text" as const, text }] };
}

export function acpSkillTools(
	getSkills: () => readonly Skill[],
	getHidden?: () => ReadonlySet<string> | undefined,
): Pick<AcpToolHost, "list" | "call"> {
	return {
		list() {
			const hidden = getHidden?.();
			return getSkills().some(skill => isSkillListed(skill, hidden)) ? tools : [];
		},
		async call(tool, args, signal) {
			signal.throwIfAborted();
			const hidden = getHidden?.();
			const skills = getSkills();
			if (tool === "skills_list") {
				if (Object.keys(args).length) return failure("skills_list takes no arguments.");
				const listed = skills
					.filter(skill => isSkillListed(skill, hidden))
					.map(({ name, description }) => ({ name, description }));
				if (!listed.length) return failure("No skills available.");
				return { content: [{ type: "text", text: JSON.stringify(listed) }] };
			}
			if (tool !== "skills_read") return failure("Unknown skill tool.");
			const { name, path: reference } = args;
			if (
				typeof name !== "string" ||
				!name ||
				(reference !== undefined && typeof reference !== "string") ||
				Object.keys(args).some(key => key !== "name" && key !== "path")
			) {
				return failure("Expected a skill name and optional reference path.");
			}
			const skill = skills.find(candidate => candidate.name === name && isSkillListed(candidate, hidden));
			if (!skill) return failure("Unknown or unavailable skill.");
			// Never forward filesystem errors containing host paths.
			const text = await readSkill(skill, reference).catch(() => undefined);
			signal.throwIfAborted();
			if (text === undefined) return failure("Cannot read skill or bundled reference.");
			return { content: [{ type: "text", text }] };
		},
	};
}
