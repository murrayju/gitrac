---
id: 132
title: Ship the using-gitrac skill in the binary and add a 'gitrac skill' installer
status: in_progress
priority: medium
assignee: justin@murr.me
labels:
  - enhancement
created: '2026-12-14T15:59:24.059Z'
createdBy: Justin Murray
updated: '2026-12-14T15:59:24.403Z'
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
