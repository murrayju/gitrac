import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import yaml from 'js-yaml';
import { GitracError, invalidInput } from '../core/errors.ts';
import type { OutputFormat } from '../core/types.ts';
import { SKILL_NAME, SKILL_TEXT } from './skill-content.ts';

// ============================================================================
// `gitrac skill`: install (or print) the embedded `using-gitrac` skill.
//
// The skill is written as `<skills dir>/using-gitrac/SKILL.md`, the portable
// Agent Skills layout, in the directories agent harnesses read:
//   - `<repo>/.agents/skills` and `~/.agents/skills` (the Agent Skills
//     convention, also read by pi and Claude Code)
//   - `<repo>/.claude/skills` and `~/.claude/skills` (Claude Code's own default)
//
// This is CLI-side, not a service operation: it writes project/tooling files
// (never `.issues/`), so it takes no repo lock and makes no commit — the
// installed skill is a file you commit yourself, like anything else in the
// repo.
// ============================================================================

/** Which skill directory convention a target uses. */
export type SkillTool = 'agents' | 'claude';

/** Where a copy of the skill lives: this project, or the user's home. */
export type SkillScope = 'project' | 'user';

/** The skill directory conventions, in the order the menu lists them. */
export const SKILL_TOOLS: readonly SkillTool[] = ['agents', 'claude'];

/** The directory (relative to a scope root) each convention reads. */
export const SKILL_TOOL_DIRECTORIES: Readonly<Record<SkillTool, string>> = {
  agents: join('.agents', 'skills'),
  claude: join('.claude', 'skills'),
};

/** How a convention is described to humans. */
export const SKILL_TOOL_LABELS: Readonly<Record<SkillTool, string>> = {
  agents: 'agents convention (.agents/skills)',
  claude: 'Claude Code (.claude/skills)',
};

/** How a scope is described to humans. */
export const SKILL_SCOPE_LABELS: Readonly<Record<SkillScope, string>> = {
  project: 'this project',
  user: 'all projects',
};

/** One place the skill can be installed. */
export interface SkillTarget {
  scope: SkillScope;
  tool: SkillTool;
  /** The skills directory (the skill goes into `<dir>/using-gitrac/`). */
  dir: string;
  /** The `SKILL.md` path that gets written. */
  file: string;
}

/** A {@link SkillTarget} in the skills directory `dir`. */
export function skillTarget(
  scope: SkillScope,
  tool: SkillTool,
  dir: string,
): SkillTarget {
  const skillsDir = resolve(dir);
  return {
    scope,
    tool,
    dir: skillsDir,
    file: join(skillsDir, SKILL_NAME, 'SKILL.md'),
  };
}

/**
 * The targets for the given scopes and conventions: `project` and `user` are
 * the scope roots (`<repo>`, `~`) and are skipped when undefined. Each
 * convention's skills directory (`.agents/skills`, `.claude/skills`) is added
 * to the root.
 */
export function skillTargets(options: {
  project?: string;
  user?: string;
  tools?: readonly SkillTool[];
}): SkillTarget[] {
  const tools = options.tools ?? SKILL_TOOLS;
  const targets: SkillTarget[] = [];
  for (const [scope, root] of [
    ['project', options.project],
    ['user', options.user],
  ] as const) {
    if (root === undefined) continue;
    for (const tool of tools) {
      targets.push(
        skillTarget(scope, tool, join(root, SKILL_TOOL_DIRECTORIES[tool])),
      );
    }
  }
  return targets;
}

/**
 * Parse a `--tool` value: one or more of `agents` / `claude`, comma-separated.
 * Defaults to `agents` (the portable Agent Skills convention) when omitted.
 */
export function parseSkillTools(value: string | undefined): SkillTool[] {
  if (value === undefined) return ['agents'];
  const tools: SkillTool[] = [];
  for (const name of value.split(',').map((part) => part.trim())) {
    if (!name) continue;
    if (name !== 'agents' && name !== 'claude') {
      throw invalidInput(
        `--tool: unknown skills directory "${name}". Use agents (.agents/skills) or claude (.claude/skills), comma-separated for both.`,
      );
    }
    if (!tools.includes(name)) tools.push(name);
  }
  if (tools.length === 0) {
    throw invalidInput(
      '--tool: give at least one of agents (.agents/skills) or claude (.claude/skills).',
    );
  }
  // Canonical order (agents first), so `claude,agents` and `agents,claude`
  // install in the same order.
  return SKILL_TOOLS.filter((tool) => tools.includes(tool));
}

/** How an installed copy compares with this gitrac's skill. */
export type SkillCopyState = 'absent' | 'same' | 'differs';

/** Whether `file` is missing, identical to `content`, or different. */
export async function skillCopyState(
  file: string,
  content: string = SKILL_TEXT,
): Promise<SkillCopyState> {
  let installed: string;
  try {
    installed = await readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    throw new GitracError(
      'error',
      `Cannot read the installed skill at ${file}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  return installed === content ? 'same' : 'differs';
}

/** What installing did to one target. */
export type SkillInstallStatus = 'installed' | 'updated' | 'unchanged';

/** The outcome for one target. */
export interface SkillInstall {
  path: string;
  status: SkillInstallStatus;
}

/**
 * Write the skill into `targets`, all or nothing: every target is checked for
 * a conflicting copy first, so a conflict on one writes none of them. An
 * identical copy is left alone (`unchanged`). A differing copy is only
 * replaced with `force` (an installed copy is normally just older, but it may
 * have been edited by hand, so it is never overwritten silently).
 */
export async function installSkillTargets(
  targets: readonly SkillTarget[],
  options: { force?: boolean; content?: string; version?: string } = {},
): Promise<SkillInstall[]> {
  const content = options.content ?? SKILL_TEXT;
  const unique = await uniqueSkillTargets(targets);
  const states = new Map<string, SkillCopyState>();
  for (const target of unique) {
    states.set(target.file, await skillCopyState(target.file, content));
  }

  const conflicts = unique.filter((t) => states.get(t.file) === 'differs');
  if (conflicts.length > 0 && !options.force) {
    throw new GitracError(
      'invalid_state',
      `The installed gitrac skill differs from the one in ${
        options.version ? `gitrac ${options.version}` : 'this gitrac'
      } (it was edited, or installed by an older gitrac): ${conflicts
        .map((t) => t.file)
        .join(', ')}. Use --force to overwrite it.`,
      { details: { paths: conflicts.map((t) => t.file) } },
    );
  }

  const installs: SkillInstall[] = [];
  for (const target of unique) {
    const state = states.get(target.file);
    if (state === 'same') {
      installs.push({ path: target.file, status: 'unchanged' });
      continue;
    }
    try {
      await mkdir(dirname(target.file), { recursive: true });
      await writeFile(target.file, content, 'utf-8');
    } catch (err) {
      throw new GitracError(
        'error',
        `Cannot write the skill to ${target.file}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err, details: { path: target.file } },
      );
    }
    installs.push({
      path: target.file,
      status: state === 'absent' ? 'installed' : 'updated',
    });
  }
  return installs;
}

/**
 * Drop duplicate targets (the same file reached through two paths, e.g. a
 * `.claude/skills` symlink to `.agents/skills`), keeping the first.
 */
export async function uniqueSkillTargets(
  targets: readonly SkillTarget[],
): Promise<SkillTarget[]> {
  const seen = new Set<string>();
  const unique: SkillTarget[] = [];
  for (const target of targets) {
    const canonical = await canonicalSkillPath(target.file);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    unique.push(target);
  }
  return unique;
}

/**
 * `file` with symlinks resolved: the deepest ancestor that exists is
 * canonicalized and the missing rest (e.g. `using-gitrac/SKILL.md`, not
 * created yet) appended, so two paths into the same directory through a
 * symlink compare equal before anything is written.
 */
async function canonicalSkillPath(file: string): Promise<string> {
  const absolute = resolve(file);
  let current = absolute;
  const missing: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return join(real, ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Parse a menu answer: numbers separated by commas or spaces (`1,3`), or
 * nothing for the default (the first entry). Returns 0-based indexes.
 */
export function parseSkillSelection(answer: string, count: number): number[] {
  const trimmed = answer.trim();
  if (!trimmed) return [0];
  const picks: number[] = [];
  for (const part of trimmed.split(/[\s,]+/).filter(Boolean)) {
    const index = /^\d+$/.test(part) ? Number.parseInt(part, 10) : Number.NaN;
    if (!Number.isInteger(index) || index < 1 || index > count) {
      throw invalidInput(
        `Invalid selection "${part}": enter a number from 1 to ${count}, or several separated by commas.`,
      );
    }
    if (!picks.includes(index - 1)) picks.push(index - 1);
  }
  return picks;
}

/** The result of `gitrac skill` when it installed something. */
export interface SkillResult {
  name: string;
  version: string;
  installed: SkillInstall[];
}

/** Paths inside the home directory are shown as `~/…` in human output. */
export function displaySkillPath(path: string, home: string): string {
  if (!home) return path;
  const prefix = home.endsWith(sep) ? home : `${home}${sep}`;
  return path.startsWith(prefix) ? `~/${path.slice(prefix.length)}` : path;
}

/** Format the result of `gitrac skill` in the `-o` format. */
export function formatSkillResult(
  result: SkillResult,
  options: { format: OutputFormat; home: string },
): string {
  switch (options.format) {
    case 'json':
      return JSON.stringify(result, null, 2);
    case 'yaml':
      return yaml.dump(result, { lineWidth: -1 }).trimEnd();
    case 'human':
      return result.installed
        .map((install) => formatSkillInstall(install, result, options.home))
        .join('\n');
  }
}

/** One line of the human result: what happened, and where. */
function formatSkillInstall(
  install: SkillInstall,
  result: SkillResult,
  home: string,
): string {
  const path = displaySkillPath(install.path, home);
  switch (install.status) {
    case 'installed':
      return `Installed the ${result.name} skill (gitrac ${result.version}) → ${path}`;
    case 'updated':
      return `Updated the ${result.name} skill (gitrac ${result.version}) → ${path}`;
    case 'unchanged':
      return `The ${result.name} skill is already up to date → ${path}`;
  }
}
