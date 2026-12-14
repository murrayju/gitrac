import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitracError } from '../../core/errors.ts';
import { skillTargets } from '../skill.ts';
import { SKILL_NAME, SKILL_TEXT } from '../skill-content.ts';
import { runSkill, type SkillContext, type SkillRunOptions } from './skill.ts';

/** Regression tests for #132: `gitrac skill`. */

const ENTRY = join(import.meta.dir, '..', '..', '..', 'index.ts');

let dir: string;
let home: string;

/** A {@link SkillRunOptions} with everything off, overridable per test. */
function options(overrides: Partial<SkillRunOptions> = {}): SkillRunOptions {
  return { format: 'human', version: '1.2.3', ...overrides };
}

/** A {@link SkillContext} that never touches the real home or terminal. */
function context(overrides: Partial<SkillContext> = {}): SkillContext {
  return {
    projectRoot: async () => null,
    home,
    isTTY: () => false,
    prompt: async () => {
      throw new Error('unexpected prompt');
    },
    stdout: () => {},
    ...overrides,
  };
}

/** Answers prompts in order (and fails if asked more). */
function answers(...replies: (string | null)[]): {
  prompt: (question: string) => Promise<string | null>;
  asked: () => string[];
} {
  const asked: string[] = [];
  let i = 0;
  return {
    asked: () => asked,
    prompt: async (question) => {
      asked.push(question);
      const reply = replies[i];
      i += 1;
      if (reply === undefined) throw new Error('unexpected extra prompt');
      return reply;
    },
  };
}

async function errorOf(promise: Promise<unknown>): Promise<GitracError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof GitracError) return err;
    throw err;
  }
  throw new Error('expected the promise to reject');
}

/** Run the CLI in `cwd` with stdin that is not a terminal, like an agent. */
async function cli(
  cwd: string,
  ...args: string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, ENTRY, ...args], {
    cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'gitrac-skill-cli-')));
  home = join(dir, 'home');
  await mkdir(home, { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('runSkill --print', () => {
  test('writes SKILL.md, byte for byte, and installs nothing', async () => {
    let printed = '';
    const result = await runSkill(
      options({ print: true }),
      context({ stdout: (text) => (printed += text) }),
    );
    expect(result).toBeNull();
    expect(printed).toBe(SKILL_TEXT);
    expect(await Bun.file(join(dir, '.agents')).exists()).toBe(false);
  });

  test('needs no terminal, repo or destination', async () => {
    const result = await runSkill(
      options({ print: true }),
      context({ isTTY: () => false, projectRoot: async () => null }),
    );
    expect(result).toBeNull();
  });

  test('cannot be combined with a destination', async () => {
    for (const overrides of [
      { project: true },
      { user: true },
      { path: dir },
    ] satisfies Partial<SkillRunOptions>[]) {
      const err = await errorOf(
        runSkill(options({ print: true, ...overrides }), context()),
      );
      expect(err.code).toBe('invalid_input');
    }
  });

  test('never resolves the project root', async () => {
    let asked = 0;
    await runSkill(
      options({ print: true }),
      context({
        projectRoot: async () => {
          asked += 1;
          return null;
        },
      }),
    );
    expect(asked).toBe(0);
  });

  test('cannot be combined with --force', async () => {
    const err = await errorOf(
      runSkill(options({ print: true, force: true }), context()),
    );
    expect(err.code).toBe('invalid_input');
  });

  test('cannot be combined with --tool', async () => {
    const err = await errorOf(
      runSkill(options({ print: true, tool: 'claude' }), context()),
    );
    expect(err.code).toBe('invalid_input');
  });
});

describe('runSkill destinations', () => {
  test('--project writes into the repo', async () => {
    const result = await runSkill(
      options({ project: true }),
      context({ projectRoot: async () => dir }),
    );
    expect(result?.installed).toEqual([
      {
        path: join(dir, '.agents', 'skills', SKILL_NAME, 'SKILL.md'),
        status: 'installed',
      },
    ]);
    expect(await readFile(result?.installed[0]?.path as string, 'utf-8')).toBe(
      SKILL_TEXT,
    );
  });

  test('--project outside a git repository is an error', async () => {
    const err = await errorOf(
      runSkill(
        options({ project: true }),
        context({ projectRoot: async () => null }),
      ),
    );
    expect(err.code).toBe('not_a_git_repo');
  });

  test('--user writes into the home directory', async () => {
    const result = await runSkill(
      options({ user: true, tool: 'claude' }),
      context(),
    );
    expect(result?.installed).toEqual([
      {
        path: join(home, '.claude', 'skills', SKILL_NAME, 'SKILL.md'),
        status: 'installed',
      },
    ]);
  });

  test('--project --user --tool agents,claude installs all four', async () => {
    const result = await runSkill(
      options({ project: true, user: true, tool: 'agents,claude' }),
      context({ projectRoot: async () => dir }),
    );
    expect(result?.installed.map((i) => i.path)).toEqual(
      skillTargets({ project: dir, user: home }).map((t) => t.file),
    );
  });

  test('--path installs into <dir>/using-gitrac/SKILL.md', async () => {
    const target = join(dir, 'custom-skills');
    const result = await runSkill(
      options({ path: target }),
      context({ projectRoot: async () => dir }),
    );
    expect(result?.installed).toEqual([
      { path: join(target, SKILL_NAME, 'SKILL.md'), status: 'installed' },
    ]);
  });

  test('an empty --path is rejected', async () => {
    for (const path of ['', '   ']) {
      const err = await errorOf(
        runSkill(options({ path }), context({ projectRoot: async () => dir })),
      );
      expect(err.code).toBe('invalid_input');
    }
  });

  test('an invalid flag wins over a missing repository', async () => {
    let asked = 0;
    const err = await errorOf(
      runSkill(
        options({ project: true, tool: 'bogus' }),
        context({
          projectRoot: async () => {
            asked += 1;
            return null;
          },
        }),
      ),
    );
    expect(err.code).toBe('invalid_input');
    expect(asked).toBe(0);
  });

  test('--user and --path never run git', async () => {
    const counting = () => {
      let asked = 0;
      return {
        asked: () => asked,
        projectRoot: async () => {
          asked += 1;
          return null;
        },
      };
    };
    const user = counting();
    await runSkill(options({ user: true }), context(user));
    const custom = counting();
    await runSkill(options({ path: join(dir, 'custom') }), context(custom));
    expect(user.asked()).toBe(0);
    expect(custom.asked()).toBe(0);
  });

  test('--tool without --project or --user is rejected', async () => {
    const err = await errorOf(runSkill(options({ tool: 'claude' }), context()));
    expect(err.code).toBe('invalid_input');

    const withPath = await errorOf(
      runSkill(options({ tool: 'claude', path: dir }), context()),
    );
    expect(withPath.code).toBe('invalid_input');
  });

  test('a differing copy needs --force', async () => {
    await runSkill(
      options({ project: true }),
      context({ projectRoot: async () => dir }),
    );
    const file = join(dir, '.agents', 'skills', SKILL_NAME, 'SKILL.md');
    await writeFile(file, 'hand edited\n');

    const err = await errorOf(
      runSkill(
        options({ project: true }),
        context({ projectRoot: async () => dir }),
      ),
    );
    expect(err.code).toBe('invalid_state');
    expect(err.message).toContain('--force');

    const forced = await runSkill(
      options({ project: true, force: true }),
      context({ projectRoot: async () => dir }),
    );
    expect(forced?.installed[0]?.status).toBe('updated');
    expect(await readFile(file, 'utf-8')).toBe(SKILL_TEXT);
  });
});

describe('runSkill menu', () => {
  test('without a terminal and no flags it says what to pass', async () => {
    const err = await errorOf(
      runSkill(options(), context({ isTTY: () => false })),
    );
    expect(err.code).toBe('invalid_input');
    expect(err.message).toContain('--print');
    expect(err.message).toContain('--project');
  });

  test('lists the destinations and installs the chosen one', async () => {
    const prompt = answers('2');
    const result = await runSkill(
      options(),
      context({
        isTTY: () => true,
        projectRoot: async () => dir,
        prompt: prompt.prompt,
      }),
    );
    const menu = prompt.asked()[0] ?? '';
    expect(menu).toContain('1)');
    expect(menu).toContain('4)');
    expect(menu).toContain('not installed');
    // 2 = this project, Claude Code.
    expect(result?.installed).toEqual([
      {
        path: join(dir, '.claude', 'skills', SKILL_NAME, 'SKILL.md'),
        status: 'installed',
      },
    ]);
  });

  test('Enter installs the first destination', async () => {
    const result = await runSkill(
      options(),
      context({
        isTTY: () => true,
        projectRoot: async () => dir,
        prompt: answers('').prompt,
      }),
    );
    expect(result?.installed[0]?.path).toBe(
      join(dir, '.agents', 'skills', SKILL_NAME, 'SKILL.md'),
    );
  });

  test('outside a git repo it only offers the user directories', async () => {
    const prompt = answers('1');
    const result = await runSkill(
      options(),
      context({
        isTTY: () => true,
        projectRoot: async () => null,
        prompt: prompt.prompt,
      }),
    );
    expect(prompt.asked()[0]).not.toContain(dir);
    expect(result?.installed[0]?.path).toBe(
      join(home, '.agents', 'skills', SKILL_NAME, 'SKILL.md'),
    );
  });

  test('lists a symlinked skills directory once', async () => {
    // `.claude/skills -> .agents/skills`, as some repos set up.
    await mkdir(join(dir, '.agents', 'skills'), { recursive: true });
    await mkdir(join(dir, '.claude'), { recursive: true });
    await symlink(
      join(dir, '.agents', 'skills'),
      join(dir, '.claude', 'skills'),
    );
    const prompt = answers('2');
    const result = await runSkill(
      options(),
      context({
        isTTY: () => true,
        projectRoot: async () => dir,
        prompt: prompt.prompt,
      }),
    );
    const menu = prompt.asked()[0] ?? '';
    // The project's `.claude/skills` symlink to `.agents/skills` is the same
    // directory, so it is not offered a second time.
    expect(menu).not.toContain(join(dir, '.claude'));
    // Entry 2 is the user's first directory, not the symlinked duplicate.
    expect(result?.installed[0]?.path).toBe(
      join(home, '.agents', 'skills', SKILL_NAME, 'SKILL.md'),
    );
  });

  test('a comma-separated answer installs several', async () => {
    const result = await runSkill(
      options(),
      context({
        isTTY: () => true,
        projectRoot: async () => dir,
        prompt: answers('1,3').prompt,
      }),
    );
    expect(result?.installed.map((i) => i.path)).toEqual([
      join(dir, '.agents', 'skills', SKILL_NAME, 'SKILL.md'),
      join(home, '.agents', 'skills', SKILL_NAME, 'SKILL.md'),
    ]);
  });

  test('asks before overwriting a differing copy', async () => {
    const file = join(dir, '.agents', 'skills', SKILL_NAME, 'SKILL.md');
    const targets = skillTargets({ project: dir, tools: ['agents'] });
    await mkdir(join(dir, '.agents', 'skills', SKILL_NAME), {
      recursive: true,
    });
    await writeFile(file, 'hand edited\n');
    expect(targets).toHaveLength(1);

    const declined = answers('1', 'n');
    const err = await errorOf(
      runSkill(
        options(),
        context({
          isTTY: () => true,
          projectRoot: async () => dir,
          prompt: declined.prompt,
        }),
      ),
    );
    expect(err.code).toBe('confirmation_required');
    expect(declined.asked()[1]).toContain('Overwrite');
    expect(await readFile(file, 'utf-8')).toBe('hand edited\n');

    const accepted = answers('1', 'y');
    const result = await runSkill(
      options(),
      context({
        isTTY: () => true,
        projectRoot: async () => dir,
        prompt: accepted.prompt,
      }),
    );
    expect(result?.installed[0]?.status).toBe('updated');
    expect(await readFile(file, 'utf-8')).toBe(SKILL_TEXT);
  });

  test('EOF (Ctrl-D) installs nothing', async () => {
    const err = await errorOf(
      runSkill(
        options(),
        context({
          isTTY: () => true,
          projectRoot: async () => dir,
          prompt: answers(null).prompt,
        }),
      ),
    );
    expect(err.code).toBe('confirmation_required');
    expect(await Bun.file(join(dir, '.agents')).exists()).toBe(false);
  });

  test('--force skips the overwrite question', async () => {
    await runSkill(
      options({ project: true }),
      context({ projectRoot: async () => dir }),
    );
    const file = join(dir, '.agents', 'skills', SKILL_NAME, 'SKILL.md');
    await writeFile(file, 'hand edited\n');
    const prompt = answers('1');
    const result = await runSkill(
      options({ force: true }),
      context({
        isTTY: () => true,
        projectRoot: async () => dir,
        prompt: prompt.prompt,
      }),
    );
    expect(result?.installed[0]?.status).toBe('updated');
    expect(prompt.asked()).toHaveLength(1);
  });
});

describe('gitrac skill (CLI)', () => {
  test('--print needs no git repo and is byte-identical', async () => {
    const outside = join(dir, 'outside');
    await mkdir(outside);
    const { code, stdout, stderr } = await cli(outside, 'skill', '--print');
    expect(stderr).toBe('');
    expect(code).toBe(0);
    expect(stdout).toBe(SKILL_TEXT);
  });

  test('no flags without a terminal exits 2 and installs nothing', async () => {
    const { code, stdout, stderr } = await cli(dir, 'skill');
    expect(code).toBe(2);
    expect(stdout).toBe('');
    expect(stderr).toContain('not a terminal');
    expect(await Bun.file(join(dir, '.agents')).exists()).toBe(false);
  });

  test('--project installs into the repo, reported as json', async () => {
    const git = (await import('node:child_process')).execFileSync;
    git('git', ['init', '-q', dir]);

    const first = await cli(dir, 'skill', '--project', '-o', 'json');
    expect(first.code).toBe(0);
    const installed = JSON.parse(first.stdout) as {
      name: string;
      installed: { path: string; status: string }[];
    };
    expect(installed.name).toBe(SKILL_NAME);
    expect(installed.installed).toEqual([
      {
        path: join(dir, '.agents', 'skills', SKILL_NAME, 'SKILL.md'),
        status: 'installed',
      },
    ]);

    const second = await cli(dir, 'skill', '--project', '-o', 'json');
    expect(second.code).toBe(0);
    expect(JSON.parse(second.stdout).installed[0].status).toBe('unchanged');
  });

  test('a conflict exits 3 with the path, and --force fixes it', async () => {
    const git = (await import('node:child_process')).execFileSync;
    git('git', ['init', '-q', dir]);
    await cli(dir, 'skill', '--project');
    const file = join(dir, '.agents', 'skills', SKILL_NAME, 'SKILL.md');
    await writeFile(file, 'hand edited\n');

    const conflict = await cli(dir, 'skill', '--project', '-o', 'json');
    expect(conflict.code).toBe(3);
    expect(conflict.stdout).toBe('');
    expect(conflict.stderr).toContain(file);
    expect(JSON.parse(conflict.stderr.trim()).error.code).toBe('invalid_state');

    const forced = await cli(dir, 'skill', '--project', '--force');
    expect(forced.code).toBe(0);
    expect(await readFile(file, 'utf-8')).toBe(SKILL_TEXT);
  });

  test('--project outside a git repo exits 8', async () => {
    const outside = join(dir, 'outside');
    await mkdir(outside);
    const { code, stderr } = await cli(outside, 'skill', '--project');
    expect(code).toBe(8);
    expect(stderr).toContain('Not inside a git repository');
  });

  test('bad flags exit 2 before the missing repo is reported', async () => {
    const outside = join(dir, 'outside');
    await mkdir(outside);
    for (const args of [
      ['--project', '--tool', 'bogus'],
      ['--print', '--project'],
      ['--print', '--force'],
      ['--path', ''],
    ]) {
      const { code, stderr } = await cli(outside, 'skill', ...args);
      expect({ args, code, stderr }).toMatchObject({ args, code: 2 });
    }
  });

  test('--user honors HOME', async () => {
    const outside = join(dir, 'outside');
    await mkdir(outside);
    const proc = Bun.spawn(
      [process.execPath, ENTRY, 'skill', '--user', '-o', 'json'],
      {
        cwd: outside,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, HOME: home },
      },
    );
    const [stdout, code] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout).installed[0].path).toBe(
      join(home, '.agents', 'skills', SKILL_NAME, 'SKILL.md'),
    );
  });
});
