/** The skills in Orbit's own prompts/skills folder. */
type BuiltInSkillName = "orchestrator" | "saving-knowledge";

/** A built-in skill's body without its frontmatter, read from Orbit's install and never from the user's repo. */
export async function builtInSkill(name: BuiltInSkillName): Promise<string> {
  const text = await Bun.file(new URL(`../prompts/skills/${name}/SKILL.md`, import.meta.url)).text();
  return text.replace(/^---\n[\s\S]*?\n---\n+/, "");
}
