import { homedir } from 'node:os';
import type { Command } from 'commander';
import packageJson from '../../../package.json' with { type: 'json' };
import { GitracError, invalidInput } from '../../core/errors.ts';
import type { OutputFormat } from '../../core/types.ts';
import {
  getGlobalOptions,
  ProjectRootError,
  resolveProjectRoot,
} from '../global-options.ts';
import { promptLine, stdinIsTTY } from '../prompt.ts';
import {
  displaySkillPath,
  formatSkillResult,
  installSkillTargets,
  parseSkillSelection,
  parseSkillTools,
  SKILL_SCOPE_LABELS,
  SKILL_TOOL_LABELS,
  type SkillCopyState,
  type SkillResult,
  type SkillTarget,
  skillCopyState,
  skillTarget,
  skillTargets,
  uniqueSkillTargets,
} from '../skill.ts';
import { SKILL_NAME, SKILL_TEXT } from '../skill-content.ts';

/** `gitrac skill` flags. */
export interface SkillOptions {
  /** Print `SKILL.md` to stdout and install nothing. */
  print?: boolean;
  /** Install into this git repository. */
  project?: boolean;
  /** Install into the home directory (every project). */
  user?: boolean;
  /** Skill directory convention(s), comma-separated (`agents`, `claude`). */
  tool?: string;
  /** Install into this skills directory instead. */
  path?: string;
  /** Replace an installed copy that differs. */
  force?: boolean;
}

/** The options {@link runSkill} needs, including the resolved globals. */
export interface SkillRunOptions extends SkillOptions {
  format: OutputFormat;
  /** The running gitrac's version, reported in the result. */
  version: string;
}

/** What `gitrac skill` touches outside the filesystem (injectable for tests). */
export interface SkillContext {
  /**
   * The git repository root, or null outside a git repo when it is not
   * `required`. Called only when a target needs it, so `--print`, `--user` and
   * `--path` never run git.
   */
  projectRoot: (options: { required: boolean }) => Promise<string | null>;
  /** The user's home directory. */
  home: string;
  /** Whether stdin is an interactive terminal (so we may ask). */
  isTTY: () => boolean;
  /** Ask a question (on stderr); resolves to the answer, or null on EOF. */
  prompt: (question: string) => Promise<string | null>;
  /** Write to stdout (used only by `--print`). */
  stdout: (text: string) => void;
}

/**
 * `gitrac skill`: print the embedded `using-gitrac` skill, or install it into
 * an agent's skills directory. With no destination flags it asks (numbered
 * menu) where to put it; without a terminal it needs one of them.
 *
 * Returns the install result, or null when `--print` wrote the skill out.
 */
export async function runSkill(
  options: SkillRunOptions,
  context: SkillContext,
): Promise<SkillResult | null> {
  if (options.print) {
    if (
      options.project ||
      options.user ||
      options.path !== undefined ||
      options.force
    ) {
      throw invalidInput(
        '--print only prints the skill; it cannot be combined with --project, --user, --path or --force.',
      );
    }
    if (options.tool !== undefined) {
      throw invalidInput(
        '--tool only applies to an install: use it with --project or --user.',
      );
    }
    context.stdout(SKILL_TEXT);
    return null;
  }

  // Validate every flag before touching git or the disk (input errors win).
  if (options.tool !== undefined && !options.project && !options.user) {
    throw invalidInput(
      '--tool needs --project or --user (--path installs into the directory you give it).',
    );
  }
  if (options.path !== undefined && !options.path.trim()) {
    throw invalidInput('--path: give a directory to install into.');
  }
  const tools = parseSkillTools(options.tool);

  const targets: SkillTarget[] = [];
  if (options.project) {
    const projectRoot = await context.projectRoot({ required: true });
    if (!projectRoot) {
      throw new GitracError(
        'not_a_git_repo',
        'Not inside a git repository: --project installs the skill in the repository gitrac is run in.',
      );
    }
    targets.push(...skillTargets({ project: projectRoot, tools }));
  }
  if (options.user) {
    targets.push(...skillTargets({ user: context.home, tools }));
  }
  if (options.path !== undefined) {
    // A custom skills directory (resolved against the cwd, like other path
    // flags); the scope/tool fields are unused for it.
    targets.push(skillTarget('user', 'agents', options.path));
  }

  let force = options.force === true;
  if (targets.length === 0) {
    const projectRoot = await context.projectRoot({ required: false });
    const choice = await askWhereToInstall(context, {
      version: options.version,
      force,
      projectRoot,
    });
    targets.push(...choice.targets);
    force = force || choice.force;
  }

  const installed = await installSkillTargets(targets, {
    force,
    version: options.version,
  });
  return { name: SKILL_NAME, version: options.version, installed };
}

/** How the menu describes an existing copy. */
function describeCopyState(state: SkillCopyState, version: string): string {
  switch (state) {
    case 'absent':
      return 'not installed';
    case 'same':
      return 'up to date';
    case 'differs':
      return `differs from gitrac ${version}`;
  }
}

/**
 * Ask where to install the skill. The menu lists this project's directories
 * first (only inside a git repo), then the user's. Selecting a copy that
 * differs asks before overwriting it.
 */
async function askWhereToInstall(
  context: SkillContext,
  options: { version: string; force: boolean; projectRoot: string | null },
): Promise<{ targets: SkillTarget[]; force: boolean }> {
  const { version, projectRoot } = options;
  if (!context.isTTY()) {
    throw invalidInput(
      'No destination selected (stdin is not a terminal): pass --print, --project, --user or --path <dir>.',
    );
  }
  // Every convention, deduplicated first so a symlinked skills directory is
  // listed (and written) once: `--tool` needs a destination flag, and the menu
  // lists what an agent harness could read here.
  const candidates = await uniqueSkillTargets(
    skillTargets({
      ...(projectRoot ? { project: projectRoot } : {}),
      user: context.home,
    }),
  );
  const states: SkillCopyState[] = [];
  for (const candidate of candidates) {
    states.push(await skillCopyState(candidate.file));
  }

  const lines = [
    `Install the ${SKILL_NAME} skill (gitrac ${version}) where?`,
    ...candidates.map((candidate, i) => {
      const state = states[i] ?? 'absent';
      return `  ${i + 1}) ${displaySkillPath(candidate.file, context.home)} (${SKILL_SCOPE_LABELS[candidate.scope]}, ${SKILL_TOOL_LABELS[candidate.tool]}) — ${describeCopyState(state, version)}`;
    }),
    'Enter one or more numbers separated by commas, or press Enter for 1.',
    'For another directory, use --path <dir> instead.',
    `Install where? [1]`,
  ];
  const answer = await context.prompt(lines.join('\n'));
  if (answer === null) {
    throw new GitracError(
      'confirmation_required',
      'No destination selected; nothing was installed.',
    );
  }
  const picks = parseSkillSelection(answer, candidates.length);
  const targets = picks
    .map((index) => candidates[index])
    .filter((target): target is SkillTarget => target !== undefined);
  if (options.force) return { targets, force: options.force };
  const differing = picks
    .filter((index) => states[index] === 'differs')
    .map((index) => candidates[index])
    .filter((target): target is SkillTarget => target !== undefined);
  if (differing.length === 0) return { targets, force: false };
  const overwrite = await context.prompt(
    `Overwrite ${
      differing.length === 1 ? 'the installed skill' : 'the installed skills'
    } at ${differing.map((t) => displaySkillPath(t.file, context.home)).join(', ')} (differs from gitrac ${version})? [y/N]`,
  );
  if (!overwrite || !/^y(es)?$/i.test(overwrite.trim())) {
    throw new GitracError(
      'confirmation_required',
      `Not confirmed; the skill was not overwritten. Delete the file(s) or use --force to replace ${
        differing.length === 1 ? 'it' : 'them'
      }.`,
      { details: { paths: differing.map((t) => t.file) } },
    );
  }
  return { targets, force: true };
}

/**
 * The project root for `gitrac skill`, or null when it is optional (the menu)
 * and this is not a git repository. With `required` (an explicit
 * `--project`), a missing repo is the usual friendly error.
 */
async function projectRootForSkill(
  program: Command,
  required: boolean,
): Promise<string | null> {
  const { dir } = getGlobalOptions(program);
  try {
    return await resolveProjectRoot(dir, { requireInit: false });
  } catch (err) {
    if (required || !(err instanceof ProjectRootError)) throw err;
    return null;
  }
}

export function registerSkillCommand(program: Command): void {
  program
    .command('skill')
    .description(
      'Install the using-gitrac agent skill (or print it) so coding agents know how to use gitrac. ' +
        'With no destination flag, asks where to install it (needs a terminal). ' +
        'The skill is not committed for you.',
    )
    .option('--print', 'Print SKILL.md to stdout and install nothing')
    .option('--project', 'Install for this git repository')
    .option(
      '--user',
      'Install for all of your projects (in your home directory)',
    )
    .option(
      '--tool <tools>',
      'Skills directory: agents (.agents/skills, default) or claude (.claude/skills); comma-separated for both',
    )
    .option(
      '--path <dir>',
      'Install into <dir>/using-gitrac/SKILL.md instead of a standard skills directory',
    )
    .option('--force', 'Overwrite an installed skill that differs')
    .action(async (options: SkillOptions) => {
      const format = getGlobalOptions(program).output;
      const home = homedir();
      const result = await runSkill(
        { ...options, format, version: packageJson.version },
        {
          projectRoot: (root) => projectRootForSkill(program, root.required),
          home,
          isTTY: stdinIsTTY,
          prompt: (question) => promptLine(question),
          // Not console.log: --print must be byte-identical to SKILL.md.
          stdout: (text) => {
            process.stdout.write(text);
          },
        },
      );
      if (result) console.log(formatSkillResult(result, { format, home }));
    });
}
