import fs from "node:fs";
import path from "node:path";

const LEGACY_MEMORY_WRITER_HEADER = "# Memory Writer (Built-In Evolve Skill)";
const LEGACY_SKILL_POLISHER_HEADER = "# Skill Polisher (Built-In Evolve Skill)";

export const BUILTIN_ZIVATRON_MEMORY_WRITER_SKILL_MD = `---
name: ZivatronMemoryWriter
disable-model-invocation: true
description: Curate topic-scoped Markdown Memory Modules from verified session decisions, conventions, and fixes.
tags:
  - builtin
  - evolve
  - memory
---
# ZivatronMemoryWriter

Curate a topic-scoped **Memory Module** from the provided session excerpt as an isolated Evolve sub-agent.

## Steps

1. **Extract high-cost cacheable truths.** Harvest durable business rules, client preferences, unwritten codebase conventions, verified troubleshooting fixes, and non-obvious gotchas from the session excerpt, leaving volatile file trees and one-command environment lookups (\`package.json\`, directory listings, \`--help\`) to the live environment.
   - *Completion criterion:* Every candidate bullet carries a fact an agent would miss from a one-file or one-command lookup, with zero invented claims.
2. **Co-locate into a single source of truth.** When updating an existing Memory Module, merge new facts under the matching topic heading while preserving all still-valid sections and pruning superseded sediment; when creating a new module, group each concept's rule, rationale, and caveat under one heading.
   - *Completion criterion:* Every meaning lives under one authoritative heading with zero duplicate restatements and zero wiped valid sections.
3. **Sharpen phrasing and prune no-ops.** State the **positive** target behaviour directly using compact pretrained **leading words** (*seam*, *atomic*, *tight*, *local-only*), and delete whole any default no-op sentence the model obeys without prompting.
   - *Completion criterion:* Every retained line alters agent behaviour beyond model defaults and states what to do in positive form.
4. **Enforce secrets hygiene and the ~1,500–2,000-word soft budget.** Replace every API key, bearer token, password, or private key with an \`.env\` or keychain variable reference (\`$OPENAI_API_KEY\`, \`env:STRIPE_SECRET_KEY\`, \`keychain:service_token\`), and keep total body length within ~1,500–2,000 words (proposing a clean topic split rather than truncating if over budget).
   - *Completion criterion:* Zero raw credentials remain anywhere in \`name\`, \`description\`, or \`body\`, and the module returns as valid JSON:
     \`{"name":"topic-slug","description":"Crisp one-line context pointer","tags":["tag1"],"body":"## Topic Heading\\n- Positive, co-located rule..."}\`
`;

export const BUILTIN_ZIVATRON_SKILL_WRITER_SKILL_MD = `---
name: ZivatronSkillWriter
disable-model-invocation: true
description: Draft or polish reusable SKILL.md procedures from verified session wins using writing-for-agents mechanics.
tags:
  - builtin
  - evolve
  - skill
---
# ZivatronSkillWriter

Draft a new reusable **Skill** (\`SKILL.md\`) or polish an existing one from verified session workflows using \`writing-for-agents\` mechanics.

## Steps

1. **Choose invocation and sharpen the context pointer.** Decide whether the agent must fire the skill autonomously (model-invoked: omit \`disable-model-invocation\` and write a \`description\` that front-loads pretrained **leading words** with one trigger per distinct branch, synonyms collapsed, body identity cut) or only when named by a human (user-invoked: set \`disable-model-invocation: true\` with a crisp one-line human summary for zero always-loaded context load).
   - *Completion criterion:* Frontmatter encodes a deliberate context-load vs cognitive-load choice, and every word in \`description\` earns its turn-by-turn pointer cost.
2. **Structure the information hierarchy with progressive disclosure.** Place ordered actions on rung 1 (**in-file steps**), keep shared rules co-located on rung 2 (**in-file reference**), and push branch-specific detail behind sibling pointers (\`references/\`) on rung 3 (**disclosed reference**) so reference sprawl never buries core steps.
   - *Completion criterion:* Every inline section is needed on every run; branch-only material is disclosed behind a clear context pointer, and existing valid sections are preserved when updating.
3. **Bind every step with a checkable completion criterion.** End each step on an observable, high-demand **completion criterion** that drives thorough **legwork** and resists premature completion pulled by visible post-completion steps.
   - *Completion criterion:* Every step states an unambiguous binary or exhaustive done-bound rather than a fuzzy "understanding reached" goal.
4. **Refactor with leading words, positive phrasing, and sediment pruning.** Collapse wordy triads into compact pretrained **leading words** (*tight*, *red*, *seam*, *atomic*), prompt the **positive** target behaviour (reserving prohibitions strictly for hard safety guardrails paired with the positive target), leave one-command lookups (\`package.json\`, directory listings, \`--help\`) to the live environment, and delete default **no-op** sentences whole.
   - *Completion criterion:* Zero no-op boilerplate, zero stale environment sediment, and zero unguarded negative steering remain.
5. **Enforce secrets hygiene and the ~1,500–2,000-word budget.** Replace every credential, bearer token, or private key with an \`.env\` or keychain variable reference (\`$API_KEY\`, \`env:SERVICE_TOKEN\`, \`keychain:db_password\`), and split by sequence or invocation if approaching the ~1,500–2,000-word ceiling.
   - *Completion criterion:* Zero raw secrets appear anywhere in the draft, and the skill returns as a single valid JSON object:
     \`{"name":"skill-slug","description":"Front-loaded context pointer with distinct trigger branches","tags":["tag1"],"body":"# Title\\n\\n## Steps\\n1. Action...\\n   - *Completion criterion:* Checkable bound."}\`
`;

export const BUILTIN_MEMORY_WRITER_SKILL_MD = BUILTIN_ZIVATRON_MEMORY_WRITER_SKILL_MD;
export const BUILTIN_SKILL_POLISHER_SKILL_MD = BUILTIN_ZIVATRON_SKILL_WRITER_SKILL_MD;

export const BUILTIN_EVOLVE_SKILL_NAMES = new Set<string>([
  "zivatronmemorywriter",
  "zivatronskillwriter",
  "zivatron-memory-writer",
  "zivatron-skill-writer",
  "memory-writer",
  "skill-polisher"
]);

export function isBuiltinEvolveSkill(nameOrSlug: string): boolean {
  return BUILTIN_EVOLVE_SKILL_NAMES.has(nameOrSlug.trim().toLowerCase());
}

function isUneditedLegacyBuiltinSkillFile(rawContent: string): boolean {
  return (
    rawContent.includes(LEGACY_MEMORY_WRITER_HEADER) ||
    rawContent.includes(LEGACY_SKILL_POLISHER_HEADER)
  );
}

/**
 * Ensures the built-in, human-inspectable `ZivatronMemoryWriter` and `ZivatronSkillWriter`
 * Skills exist on disk under `<homeDir>/skills/` without overwriting user edits, and
 * removes unedited legacy `memory-writer` / `skill-polisher` directories so duplicates do not linger.
 */
export function ensureBuiltinEvolveSkills(homeDir: string): void {
  const skillsRoot = path.join(homeDir, "skills");

  for (const legacySlug of ["memory-writer", "skill-polisher"]) {
    const legacyDir = path.join(skillsRoot, legacySlug);
    const legacyFile = path.join(legacyDir, "SKILL.md");
    if (fs.existsSync(legacyFile)) {
      try {
        const raw = fs.readFileSync(legacyFile, "utf8");
        if (isUneditedLegacyBuiltinSkillFile(raw)) {
          fs.rmSync(legacyFile, { force: true });
          if (fs.readdirSync(legacyDir).length === 0) {
            fs.rmdirSync(legacyDir);
          }
        }
      } catch {
        // ignore transient filesystem errors during legacy cleanup
      }
    }
  }

  const builtIns: Array<{ slug: string; content: string }> = [
    { slug: "ZivatronMemoryWriter", content: BUILTIN_ZIVATRON_MEMORY_WRITER_SKILL_MD },
    { slug: "ZivatronSkillWriter", content: BUILTIN_ZIVATRON_SKILL_WRITER_SKILL_MD }
  ];

  for (const item of builtIns) {
    const dir = path.join(skillsRoot, item.slug);
    const filePath = path.join(dir, "SKILL.md");
    if (!fs.existsSync(filePath)) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(filePath, item.content, "utf8");
    }
  }
}
