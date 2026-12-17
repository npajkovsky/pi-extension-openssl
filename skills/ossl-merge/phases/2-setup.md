# Phase 2 — Setup: refresh, triage, targets, budget

Reached only when phase 1 returned PROCEED. Produces the **target list**, which
phases 3–4 must not extend. A branch not on this list gets no worker, no build,
no command, and no closing-comment mention.

## Refresh

`merge_triage` refreshes by default (`refresh: true`). If the main checkout has
uncommitted work, leave it alone: triage reads `origin/<branch>`, so a dirty
worktree is harmless.

## Triage — pass the labels

Always pass `labels` (the PR's `branch:` labels) and `base`. **This is what makes
the scope decision for you.** Without them the tool can only give the unscoped
candidate view, and you would have to redo the scope reasoning by hand.

```
merge_triage(main=<clone>,
             base=<base.ref>,
             labels=["branch: master","branch: 4.1", ...],
             targets=[master, openssl-3.0, openssl-3.4, openssl-3.5,
                      openssl-4.0, openssl-4.1],
             paths=[<modified paths>], added_paths=[<added paths>],
             head_sha=<head>)
```

The file list from phase 1 is split by status: `modified` paths go in `paths`,
`added` paths go in `added_paths`. An added file is absent from every target by
definition, so passing it as a dependency marks even the PR's own base branch
BLOCKED-DEPENDENCY. A path in neither list is a blind spot.

The tool returns four lines. **Only the first one names work:**

| line | meaning | what you do |
|---|---|---|
| `TARGETS` | labelled (or base) + maintained + needs cherry-check | these get workers |
| `BLOCKED-DEPENDENCY` | a modified path is missing, with the owning commit | no worker, comment only |
| `STALE-LABEL` | labelled but not maintained | report for **manual PR label correction** |
| `NOT-TARGET` | unlabelled, or unmaintained | nothing. No worker, no command, no close mention |

### MAINTAINED is not a scope filter

The `branch:` labels are the whole scope. A maintained branch the PR did not
label is **not a target** — not "pending a decision", and not something to ask
the user about. `MAINTAINED` exists for one purpose: detecting a PR labelled for
an EOL branch so that stale label can be fixed **manually on the PR**.

| | labelled | unlabelled |
|---|---|---|
| **maintained** | real target: worker, build, teeth, command | **not a target — nothing to do** |
| **not maintained** | stale label: manual PR fix, do not work | nothing |

Seen in practice: PR #32144 carried `branch: master` and `branch: 4.1`. A worker
was fanned out at `openssl-3.5` because triage marked it `NEEDS-CHERRY-CHECK` on
the strength of 3.5 being maintained; 3.5 then conflicted structurally. 3.5 and
4.0 are unlabelled, so neither was ever a target. The correct targets were
`master` and `openssl-4.1` only. Passing `labels` now makes the tool return this
directly.

If a `MAINTAINED` entry and reality disagree, fix the extension's list rather
than routing around it — dropping a branch means removing it from that one set,
never adding it to an exclusion list. Its only consumer is the stale-label check,
so a wrong entry produces a wrong stale-label verdict, never a wrong target.

### Stale labels

Per dropped label, state the label, the branch, that it is not maintained, and
that the label should be removed **by hand** on the PR. Ask, do not assume:
absence from `MAINTAINED` usually means EOL, but can also be a stale allowlist.
Present both readings; never silently do either.

```
STALE LABEL (correct manually): branch: 3.4 -> openssl-3.4 is not in MAINTAINED,
  so there is no target to work and it got no worker/command. Correct the PR by
  hand by removing the `branch: 3.4` label; if 3.4 is in fact still maintained,
  add it to MAINTAINED instead.
```

## The mandatory local-tip line

`git fetch` moves `origin/<branch>` but never moves a local branch, so local
branches almost always lag the refreshed remote tips. Copy the local state into
the report **always**, including the all-up-to-date case, so the reader can tell
"nothing drifted" from "nobody checked":

```
Local master (behind 6), openssl-3.5 (behind 2) were not fast-forwarded;
  the plan starts from these local tips, not the refreshed origin/ tips.
```

If a local branch is `ahead` or `diverged`, say so loudly and **ask before
emitting commands** — a local-only commit is the user's work, not fetch lag, and
`pick-to-branch` would build on top of it.

**Record `base_tip`** (the base's refreshed remote tip) now. It is the left-hand
side of every commit count and cannot be recovered after the merge lands.

## Debris check

Before fanning out, assert the checkout is clean of an earlier run's debris:

```sh
git -C <main> worktree list | grep -E 'chk/' && echo STALE-WORKTREE
ls -d /tmp/merge-check.* 2>/dev/null && echo STALE-SCRATCH
```

Clear them first (`git -C <main> worktree remove --force <dir>`, `git branch -D
chk/...`, `rm -rf` the scratch dirs, `git worktree prune`) and re-assert. The
`merge_teeth` tool reaps this itself; the shell workers cannot.

If a previous run was **interrupted**, read its worktree first for any verdict it
reached, then remove it. Do not re-use it: you cannot tell whether its picks came
from this PR or an earlier session.

## Budget

Compute `JOBS = max(1, nproc // W)` over the workers actually fanned out, and pass
it to each brief as a **literal**, never `$(nproc)` — workers run concurrently.

OpenSSL compiles peak ~1 GB per job: if free memory is below `4 × JOBS` GB, run
the fan-out in **waves** of 2–4 workers and say the run was staged. Never skip
builds to save time; never oversubscribe into swap.

Example: 11 cores, 5 GB free, 4 targets → `JOBS = 2`, and `4 × 2 = 8 GB > 5 GB`,
so stage as two waves of two.

Decide here, and put in every brief, whether any target already failed: if so,
all workers report `tests: NOT-RUN "another target failed"`.
