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
import {
  EXIT_CONFLICT,
  EXIT_INVALID_INPUT,
  GitracError,
} from '../core/errors.ts';
import {
  formatSkillResult,
  installSkillTargets,
  parseSkillSelection,
  parseSkillTools,
  type SkillTarget,
  skillTarget,
  skillTargets,
} from './skill.ts';
import { SKILL_NAME, SKILL_TEXT } from './skill-content.ts';

/** Regression tests for #132: the embedded `using-gitrac` skill installer. */

/** The code of the error `promise` rejects with. */
async function errorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return err instanceof GitracError ? err.code : 'not-a-gitrac-error';
  }
  return 'no-error';
}

/** The single target of `targets` (a test convenience). */
function only(targets: SkillTarget[]): SkillTarget {
  expect(targets).toHaveLength(1);
  return targets[0] as SkillTarget;
}

let dir: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'gitrac-skill-')));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('embedded skill text', () => {
  test('is the SKILL.md from the repo, byte for byte', async () => {
    const file = join(
      import.meta.dir,
      '..',
      '..',
      'skills',
      'using-gitrac',
      'SKILL.md',
    );
    expect(SKILL_TEXT).toBe(await readFile(file, 'utf-8'));
  });

  test('starts with its frontmatter', () => {
    expect(SKILL_TEXT.startsWith('---\nname: using-gitrac\n')).toBe(true);
    expect(SKILL_TEXT.length).toBeGreaterThan(1000);
  });

  test('documents the command it is installed by', () => {
    expect(SKILL_TEXT).toContain('gitrac skill');
  });
});

describe('skillTargets', () => {
  test('crosses scopes with the two conventions', () => {
    const targets = skillTargets({ project: dir, user: '/home/me' });
    expect(targets.map((t) => t.file)).toEqual([
      join(dir, '.agents', 'skills', SKILL_NAME, 'SKILL.md'),
      join(dir, '.claude', 'skills', SKILL_NAME, 'SKILL.md'),
      join('/home/me', '.agents', 'skills', SKILL_NAME, 'SKILL.md'),
      join('/home/me', '.claude', 'skills', SKILL_NAME, 'SKILL.md'),
    ]);
    expect(targets.map((t) => [t.scope, t.tool])).toEqual([
      ['project', 'agents'],
      ['project', 'claude'],
      ['user', 'agents'],
      ['user', 'claude'],
    ]);
  });

  test('--tool limits the conventions', () => {
    expect(skillTargets({ user: '/home/me', tools: ['claude'] })).toHaveLength(
      1,
    );
    expect(skillTargets({ project: dir, tools: ['agents'] })[0]?.dir).toBe(
      join(dir, '.agents', 'skills'),
    );
  });

  test('--path is a skills directory, taken as given', () => {
    const target = skillTarget('user', 'agents', join(dir, 'mine'));
    expect(target.file).toBe(join(dir, 'mine', SKILL_NAME, 'SKILL.md'));
  });
});

describe('parseSkillTools', () => {
  test('defaults to the agents convention', () => {
    expect(parseSkillTools(undefined)).toEqual(['agents']);
  });

  test('accepts one or both, comma-separated', () => {
    expect(parseSkillTools('claude')).toEqual(['claude']);
    expect(parseSkillTools(' claude, agents ')).toEqual(['agents', 'claude']);
    expect(parseSkillTools('agents,agents')).toEqual(['agents']);
  });

  test('rejects anything else', async () => {
    expect(
      await errorCode(Promise.resolve().then(() => parseSkillTools('x'))),
    ).toBe('invalid_input');
    expect(
      await errorCode(Promise.resolve().then(() => parseSkillTools(','))),
    ).toBe('invalid_input');
  });
});

describe('parseSkillSelection', () => {
  test('empty means the first entry', () => {
    expect(parseSkillSelection('', 4)).toEqual([0]);
    expect(parseSkillSelection('   ', 4)).toEqual([0]);
  });

  test('accepts numbers separated by commas or spaces', () => {
    expect(parseSkillSelection('2,1', 4)).toEqual([1, 0]);
    expect(parseSkillSelection('3 4', 4)).toEqual([2, 3]);
    expect(parseSkillSelection('2,2', 4)).toEqual([1]);
  });

  test('rejects anything out of range', () => {
    for (const answer of ['0', '5', 'x', '1,x', '-1']) {
      expect(() => parseSkillSelection(answer, 4)).toThrow(
        expect.objectContaining({ code: 'invalid_input' }),
      );
    }
  });

  test('a bad selection is an invalid_input error (exit 2)', () => {
    try {
      parseSkillSelection('9', 4);
      throw new Error('expected a throw');
    } catch (err) {
      expect(err).toBeInstanceOf(GitracError);
      expect((err as GitracError).exitCode).toBe(EXIT_INVALID_INPUT);
    }
  });
});

describe('installSkillTargets', () => {
  test('installs, then reports an identical copy as unchanged', async () => {
    const target = only(skillTargets({ project: dir, tools: ['agents'] }));
    expect(await installSkillTargets([target])).toEqual([
      { path: target.file, status: 'installed' },
    ]);
    expect(await readFile(target.file, 'utf-8')).toBe(SKILL_TEXT);
    expect(await installSkillTargets([target])).toEqual([
      { path: target.file, status: 'unchanged' },
    ]);
  });

  test('a differing copy is a conflict without force', async () => {
    const target = only(skillTargets({ user: dir, tools: ['claude'] }));
    await mkdir(join(dir, '.claude', 'skills', SKILL_NAME), {
      recursive: true,
    });
    await writeFile(target.file, 'hand edited\n');

    expect(
      await errorCode(installSkillTargets([target], { version: '1.2.3' })),
    ).toBe('invalid_state');
    expect(await readFile(target.file, 'utf-8')).toBe('hand edited\n');
  });

  test('force replaces a differing copy', async () => {
    const target = only(skillTargets({ user: dir, tools: ['claude'] }));
    await mkdir(join(dir, '.claude', 'skills', SKILL_NAME), {
      recursive: true,
    });
    await writeFile(target.file, 'hand edited\n');

    expect(await installSkillTargets([target], { force: true })).toEqual([
      { path: target.file, status: 'updated' },
    ]);
    expect(await readFile(target.file, 'utf-8')).toBe(SKILL_TEXT);
  });

  test('checks every target before writing any', async () => {
    const targets = skillTargets({ project: dir, tools: ['agents', 'claude'] });
    const [agents, claude] = targets;
    await mkdir(join(dir, '.agents', 'skills', SKILL_NAME), {
      recursive: true,
    });
    await writeFile(agents?.file as string, 'hand edited\n');

    expect(await errorCode(installSkillTargets(targets))).toBe('invalid_state');
    // The other target was not created, so nothing is half-installed.
    expect(await Bun.file(claude?.file as string).exists()).toBe(false);
  });

  test('reports the conflicting paths in details', async () => {
    const target = only(skillTargets({ project: dir, tools: ['agents'] }));
    await mkdir(join(dir, '.agents', 'skills', SKILL_NAME), {
      recursive: true,
    });
    await writeFile(target.file, 'hand edited\n');
    try {
      await installSkillTargets([target]);
      throw new Error('expected a throw');
    } catch (err) {
      expect(err).toBeInstanceOf(GitracError);
      expect((err as GitracError).exitCode).toBe(EXIT_CONFLICT);
      expect((err as GitracError).details?.paths).toEqual([target.file]);
    }
  });

  test('writes a directory reached twice through a symlink once', async () => {
    const targets = [
      skillTarget('project', 'agents', join(dir, 'real')),
      skillTarget('user', 'claude', join(dir, 'link')),
    ];
    await mkdir(join(dir, 'real'), { recursive: true });
    await symlink(join(dir, 'real'), join(dir, 'link'));

    const installs = await installSkillTargets(targets);
    expect(installs).toHaveLength(1);
    expect(installs[0]?.status).toBe('installed');
  });
});

describe('formatSkillResult', () => {
  const result = {
    name: SKILL_NAME,
    version: '1.2.3',
    installed: [
      {
        path: '/home/me/.agents/skills/using-gitrac/SKILL.md',
        status: 'installed' as const,
      },
      {
        path: '/repo/.claude/skills/using-gitrac/SKILL.md',
        status: 'updated' as const,
      },
      {
        path: '/repo/.agents/skills/using-gitrac/SKILL.md',
        status: 'unchanged' as const,
      },
    ],
  };

  test('human output shortens home paths and says what happened', () => {
    const text = formatSkillResult(result, {
      format: 'human',
      home: '/home/me',
    });
    expect(text.split('\n')).toEqual([
      'Installed the using-gitrac skill (gitrac 1.2.3) → ~/.agents/skills/using-gitrac/SKILL.md',
      'Updated the using-gitrac skill (gitrac 1.2.3) → /repo/.claude/skills/using-gitrac/SKILL.md',
      'The using-gitrac skill is already up to date → /repo/.agents/skills/using-gitrac/SKILL.md',
    ]);
  });

  test('json output is the machine-readable result', () => {
    const parsed = JSON.parse(
      formatSkillResult(result, { format: 'json', home: '/home/me' }),
    );
    expect(parsed).toEqual(result);
  });

  test('yaml output carries the same fields', () => {
    const text = formatSkillResult(result, {
      format: 'yaml',
      home: '/home/me',
    });
    expect(text).toContain('name: using-gitrac');
    expect(text).toContain('version: 1.2.3');
    expect(text).toContain('status: unchanged');
  });
});
