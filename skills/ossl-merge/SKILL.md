---
name: "ossl-merge"
description: >-
  Pre-flight check for an OpenSSL PR merge, in four gated phases: gate the PR,
  pick targets from its branch: labels, cherry-check and test each target, then
  emit a plan. `merge_triage` decides targets from labels and settles
  BLOCKED-DEPENDENCY in one pass; `merge_teeth` runs the FULL test suite with the
  patch applied; `merge_plan` writes /tmp/merge-<pr>.sh. Use when asked to check
  an OpenSSL PR against release branches before ghmerge/pick-to-branch, to triage
  merge targets, or to verify a backport's test actually covers the fix.
  Emits a plan, never merges, pushes, or resolves conflicts.
version: 3
created: "2026-12-04"
---

# OpenSSL merge pre-flight

Four phases, in order. **Each phase has a stop condition.** Do not continue past
a stop to "gather more information" — a blocked PR needs a human decision.

| # | phase | file | stop when |
|---|---|---|---|
| 1 | **Gating** | `phases/1-gating.md` | draft, `hold:`/`waiting-for:`, no `approval: ready to merge`, unresolved `CHANGES_REQUESTED` on current head, already merged |
| 2 | **Setup** | `phases/2-setup.md` | no TARGETS; a local branch is `ahead`/`diverged` |
| 3 | **Check** | `phases/3-check.md` | a target conflicts — that branch gets a comment only |
| 4 | **Plan** | `phases/4-plan.md` | a target is not CLEAN → no PR-close line |

Read the phase file when you reach that phase. Keep its verdicts for the next one.

## The rules that survive every phase

- **The output is a plan, not a merge.** Nothing here pushes, merges, rebases a
  tracked branch, or runs `ghmerge`/`pick-to-branch`.
- **Never resolve a conflict.** A branch that does not cherry-pick is `CONFLICT`
  with no command. No `--ours/--theirs`, no `--skip`, no hunk editing.
- **Always start from a fresh view.** Refresh before triage so every verdict and
  emitted command reflects remote tips as of now.
- **Labels are the whole scope.** A branch gets a worker, a build, a teeth run, a
  command and a closing-comment mention **only** if the PR claims it with a
  `branch: X.Y` label, or it is `base.ref`. Maintenance is **not** a scope signal:
  `MAINTAINED` exists only to detect stale labels that need **manual correction
  on the PR**. Pass `labels` and `base` to `merge_triage` so it decides this.
- **Call the tools; do not re-implement their shell.** The hand version is where
  `git cherry` argument order and worktree leaks come from.
- **`<num>` is read from `origin/<base>` after the push, never predicted.** A
  rebase autosquashes `fixup!` commits, so the landed count is often far below
  the PR's commit count.

## The tools

| tool | replaces | guarantees |
|---|---|---|
| `merge_triage` | the hand-rolled `git cat-file -e` loop and EOL/scope guessing | decides TARGETS from labels; one pass over every path × branch for BLOCKED-DEPENDENCY; refreshed remote tips; local-tip divergence |
| `merge_teeth` | the "apply, build, run the test suite" dance | `PASS`/`FAIL` for the **full suite** with the patch applied (no control run) |
| `merge_plan` | the hand-assembled `bash` block | writes `/tmp/merge-<pr>.sh`; `<num>` is a `git rev-list --count` variable read from `origin/<base>` after the push, never a hardcoded number; rejects non-`@login` reviewer tokens |

## Pitfalls

- **Report every verdict in the one verdict block** (`branch:` / `verdict:` /
  `tests:` / `notes:`, one row per branch, that order). All three tools emit it;
  do not reformat their output or drop the `tests:` line, and do not invent
  synonyms (`FAIL` → `TEST-FAILURES`, `test:` → `tests:`). See phase 3.
- Do not re-implement triage or the test run in shell; call the tools.
- Fan out cherry-checks with `subagent({ workflow: "parallel", args: { tasks } })`.
  Do not generate `workflow: true` or `options.script` JavaScript for these
  workers: the built-in workflow needs neither a reply fence nor script escaping.
- Split patch paths by status: `added` paths are never dependencies. Passing an
  added file in `paths` marks every target, including the base, BLOCKED.
- Always pass `labels` and `base` to `merge_triage`, or scope falls back to
  reasoning you must not do by hand.
- For a multi-commit PR pass **all** commits to `merge_teeth`, not just the head.
- Omit `test_command` to `merge_teeth`: the default is the **full suite**. Narrowing
  it to one recipe hides neighbour regressions, so override only for a documented
  exception and say why.
- `FAIL` is a review finding: never edit the PR's code in response.
- Do not describe a `merge_teeth` `PASS` as "the test has teeth" — there is no
  control run to prove it.
- `merge_teeth` runs are parallel-safe: the tool adds a DETACHED worktree, so it
  never writes the shared `.git/config` and never races `.git/config.lock`. Do not
  serialise teeth runs as a workaround for a lock error — that error means an
  extension older than the `--detach` fix. See `phases/3-check.md`.
- Workers' `git worktree add -b` DOES take `.git/config.lock`; a parallel fan-out
  can lose a worker to it. Re-run that branch alone; do not widen the fan-out.
- Pass `ccache: true` and a shared `ccache_dir` outside the scratch dir to every
  `merge_teeth` call; never set both ccache and sccache.
- Never build while any target in the run failed: `tests: NOT-RUN "another target
  failed"` everywhere, decided by the parent before briefs.
- Never emit a bare `pick-to-branch <sha> <target>`; state `<num>`.
- Add `--nobuild` when the pre-flight already built and tested every target.
- Every `ghmerge` needs `--noself`; reviewers are `@<github-login>` tokens.
- Pass `--repo openssl/openssl` to every `gh` command, and **always** to
  `gh pr close`: the plan is typically run from `openssl-merge`, where `gh`
  cannot infer the repo.
- Never give workers `-j$(nproc)`; divide cores and budget memory per 5.

The verification checklist lives in `phases/4-plan.md`. Items marked **gate**
belong to an earlier phase — go back rather than plan around a failure.
