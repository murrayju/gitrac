---
id: 132
title: Ship the using-gitrac skill in the binary and add a 'gitrac skill' installer
status: done
priority: medium
assignee: justin@murr.me
labels:
  - enhancement
created: '2026-12-14T15:59:24.059Z'
createdBy: Justin Murray
updated: '2026-12-14T16:55:43.914Z'
---

Projects can only get the agent skill by copying `skills/using-gitrac/SKILL.md` out of the gitrac repo by hand (README "Teach your agents the workflow"), so installed copies silently drift from the CLI they describe. The binary already embeds `dist/ui` (scripts/build.ts); embed the skill the same way and add a command to install/refresh it.

## Proposal

`gitrac skill [--print] [--project] [--user] [--tool agents|claude] [--path <dir>] [--force]`

- No flags on a terminal: interactive numbered menu of the destinations (project/user × `.agents/skills` / `.claude/skills`), marking existing copies as up to date or differing. No flags without a terminal: exit 2 with a hint.
- `--print`: the raw `SKILL.md` to stdout (byte-identical to what `--project` writes), for any harness that wants it inline.
- `--project` / `--user` (both can be given, `--tool agents,claude`): write `<dir>/using-gitrac/SKILL.md`.
- `--path <dir>`: any directory, e.g. a custom skills dir.
- Existing copy that differs needs `--force` (exit 3, `invalid_state`); interactively ask instead. An identical copy is a no-op (`unchanged`).
- Never auto-commit (`.agents/` / `.claude/` are project files, not `.issues/`), no repo lock; work outside a git repo for `--user` / `--path` / `--print`.

## Acceptance criteria
- `SKILL.md` is embedded in the compiled binary (text import) and identical to `skills/using-gitrac/SKILL.md`.
- `gitrac skill --print` works outside a git repo and in the compiled binary.
- Install targets are atomic per run: a conflict on one target writes none.
- `-o json` reports `{ name, version, installed: [{ path, status }] }`; prompts and progress go to stderr.
- Tests cover install/update/unchanged/conflict, selection parsing, non-TTY behavior and the printed text.
- README, AGENTS.md, the skill itself, www and docs/specs document `gitrac skill`.

---

### Justin Murray — 2026-12-14T16:55:43.914Z

Added `gitrac skill`, which prints or installs the agent skill that now ships inside the binary.

- `src/cli/skill-content.ts` imports `skills/using-gitrac/SKILL.md` as text; Bun embeds that text in `bun build --compile` binaries, so an installed copy always matches the running gitrac. `src/markdown.d.ts` types `.md` imports for tsc, and `scripts/build.ts` needs no change (one file, so no manifest like the web UI needs).
- `src/cli/skill.ts`: destinations are `<repo>` / `~` crossed with `.agents/skills` / `.claude/skills`, plus `--path <dir>`. `installSkillTargets` preflights every target so a conflict writes none, reports `installed` / `updated` / `unchanged`, refuses to replace a differing copy without `--force` (it may be hand-edited or older), and writes a directory reached twice through a symlink once.
- `gitrac skill` (registered in `src/cli/index.ts`): with no destination flag a terminal gets a numbered menu listing every destination with its state (`not installed` / `up to date` / `differs from gitrac X`), accepts `1,3` (Enter = 1), and asks before overwriting a differing copy; EOF installs nothing. Without a terminal it exits 2 and names the flags. Flags are validated before git or the disk is touched, `--project` outside a repo is exit 8, and `--print` writes SKILL.md to stdout byte for byte (no added newline). No repo lock and no auto-commit: the installed skill is a project file, not `.issues/`.
- Tests: `src/cli/skill.test.ts` (embedded text identity, targets, `--tool`/selection parsing, install/update/conflict/atomicity/symlink dedupe, `-o` formatting) and `src/cli/commands/skill.test.ts` (print, destinations, menu incl. EOF/overwrite/force, CLI exit codes 2/3/8, `-o json`, HOME). `src/cli/version.test.ts` now copies `skills/` too, since the CLI imports a file outside `src/`.
- Docs: README, AGENTS.md, the skill itself (so installed copies teach the command), www/index.html, and docs/specs (command row + an "Agent skill" section).

Verified with `./bun run check` (1951 tests) and with a built binary: `bin/gitrac skill --print` is byte-identical to SKILL.md, `--project` installs in a temp repo, `--user` honors HOME, and the non-TTY menu exits 2.
