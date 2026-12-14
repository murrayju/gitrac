/**
 * The `using-gitrac` agent skill (`skills/using-gitrac/SKILL.md`), embedded in
 * the CLI so `gitrac skill` prints and installs the version that matches the
 * running gitrac.
 *
 * Bun loads `.md` imports as text, and `bun build --compile` embeds that text
 * in the binary, so the executable needs no files beside it (unlike the web
 * UI, there is a single file, so no generated manifest is needed — see
 * `scripts/build.ts`). Keep `SKILL.md` as the one source of truth: it is also
 * what the gitrac repo's own `.agents/skills` (a symlink to `skills/`) serves.
 */

import skillMarkdown from '../../skills/using-gitrac/SKILL.md' with {
  type: 'text',
};

/** The skill's name: its directory name under a skills dir, and its `name:`. */
export const SKILL_NAME = 'using-gitrac';

/** Contents of `skills/using-gitrac/SKILL.md`, byte for byte. */
export const SKILL_TEXT: string = skillMarkdown;
