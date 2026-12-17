# Phase 3 — Check: cherry-pick and teeth

One `worker` subagent per branch in phase 2's TARGETS, in the extension's
built-in `parallel` workflow.
Skip this phase entirely when TARGETS is empty.

Batch each step into one bash call; turn latency, not git, is the cost.

## Per-worker brief

Self-contained; children inherit no skills. Substitute `<...>` and paste verbatim.

```
Check whether OpenSSL PR #<N> (commits <sha1> <sha2>..., first parent <parentSha>)
applies on branch <branch>. Main checkout: <main>. DRY RUN: never push, never
touch <main>'s branches, never resolve conflicts. Do NOT git fetch; objects are
local.

The PR <one line: what it fixes>. Modified: <paths>. Added: <added paths>.

1. ONE call: set up and pick. Use a UNIQUE branch name and `-b`, never `-B`:
   `-B` reuses a name, and git refuses if any worktree already owns that branch,
   which is how a stale run's leftovers make setup fail.
   SCRATCH=$(mktemp -d /tmp/merge-check.<N>.<branch>.XXXXXX)
   B=chk/pr<N>-<branch>-<unique>
   git -C <main> worktree add -q -b "$B" "$SCRATCH/<branch>" origin/<branch> || exit 1
   # ^ `|| exit 1` is mandatory: without it the shell carries on in <main>
   # and the cherry-picks land in the MAIN checkout.
   cd "$SCRATCH/<branch>" || exit 1
   test "$(git -C . rev-parse --abbrev-ref HEAD)" = "$B" || exit 1
   CHERRIES=$(git cherry origin/<branch> <headSha> <parentSha>)
   absent=$(printf '%s\n' "$CHERRIES" | grep -c '^+')
   present=$(printf '%s\n' "$CHERRIES" | grep -c '^-')
   echo "--- already-present: present=$present absent=$absent"
   for c in <sha1> <sha2>; do git cherry-pick -x "$c" || break; done; rc=$?
   # ALL commits, in order; break keeps rc from the commit that failed
   echo "--- pick exit=$rc HEAD=$(git rev-parse --short HEAD)"
   git status --short; git diff --diff-filter=U --name-only
   [ $rc -eq 0 ] || echo "CONFLICT: CHERRY_PICK_HEAD=$(git rev-parse CHERRY_PICK_HEAD)"
   # Never detect ALREADY-APPLIED with a whole-history trailer grep: it matches
   # any commit that ever carried '(cherry picked from', so it fires falsely.
   # Only a scoped `git cherry` with zero '+' lines may claim it.

1a. ALREADY-APPLIED must be corroborated against the REMOTE, not against the
   scratch branch. `git cherry` reads whatever commit the local branch points
   at, so a stale worktree branch left by an earlier run can make a branch look
   already-fixed when origin/<branch> is not. Before claiming ALREADY-APPLIED:
   git show origin/<branch>:<a modified path> | grep -F '<the fix's added line>'
   If that line is absent on origin/<branch>, the verdict is CLEAN, not
   ALREADY-APPLIED — the "present" commits were scratch debris.
   (Seen in practice: openssl-3.5 reported ALREADY-APPLIED with detailed
   evidence, while origin/openssl-3.5 still carried the old line. Trusting it
   silently drops the branch from the backport list.)

1b. If setup fails (step 1 exits non-zero), report ERROR and stop. Never
   re-use a pre-existing chk/* worktree, even one that looks "faithful": you
   cannot tell whether its picks came from this PR or an earlier session.

2. Non-zero exit: capture status, unmerged files, CHERRY_PICK_HEAD, then
   `git cherry-pick --abort`. Do NOT fix, drop files, or split the commit.
   Report CONFLICT, skip the build, go to step 5.

3. ONE call if it applied: for f in <paths>; do git cat-file -e "HEAD:$f" &&
   echo "$f yes" || echo "$f MISSING"; done; git diff --check
   origin/<branch>..HEAD; git log --format='%h %s' origin/<branch>..HEAD
   Any MISSING path is BLOCKED-DEPENDENCY — name it and show the owning commit.

4. If pick was CLEAN and nothing MISSING: build and test. This is the default.
   NEVER build when any target in the run failed — the parent says so in your
   brief; if it did, report tests: NOT-RUN "another target failed".
   ONE call: export CCACHE_DIR=$HOME/.cache/ccache; ./Configure <opts> CC="ccache gcc"
   make -sj<JOBS> build_generated; make -sj<JOBS>
   make HARNESS_JOBS=<JOBS> test   # HARNESS_JOBS must be a make var; never with HARNESS_VERBOSE
   Report pass/fail counts and failing recipes. A failure is TEST-FAILURES, not a
   conflict, and not a licence to edit code.

5. ONE call: git -C <main> worktree remove --force "$SCRATCH/<branch>";
   git -C <main> branch -D "$B"; rm -rf "$SCRATCH"; git -C <main> worktree prune.

6. Reply exactly (same key:value block every merge tool emits — keep these four
   keys in this order as separate blocks, one per branch):
   branch: <branch>
   verdict: CLEAN | ALREADY-APPLIED | CONFLICT | BLOCKED-DEPENDENCY | ERROR
   tests: PASS | TEST-FAILURES <recipes> | BUILD-SKIPPED <reason> | NOT-RUN <reason> | NOT-APPLICABLE
   notes: <commits / files-changed / conflict / missing-on-branch / trailers, condensed to two lines>
```

`merge_teeth` uses `-B` internally; that is deliberate and safe (single process,
reaps first, timestamped name) and does not relax the `-b` rule for workers.

## The verdict block

Every tool in this extension ends its output with the **same** block, one row per
branch, so triage rows, cherry-check findings and teeth results concatenate into a
single report without translating formats:

```
branch: <branch, or "-" for a run-level verdict>
verdict: <upper-case token from the phase tables>
tests: PASS | TEST-FAILURES <recipes> | NOT-RUN <reason> | NOT-APPLICABLE
notes: <one line>
```

- `merge_triage` emits one row per branch: `NEEDS-CHERRY-CHECK` (→ TARGETS),
  `BLOCKED-DEPENDENCY`, `STALE-LABEL`, `NOT-TARGET`; `tests: NOT-APPLICABLE`
  always, because triage runs no tests.
- `merge_teeth` emits one row: `PASS`, `TEST-FAILURES` (its internal `FAIL`),
  or `ERROR` with `tests: NOT-RUN <reason>`.
- `merge_plan` emits a row for the base (`CLEAN`, `tests: NOT-APPLICABLE`) and one
  per backport, each carrying the verdict and `tests` the caller passed in.

Use `TEST-FAILURES` for "it ran and something failed", `BUILD-FAILURES` for "the
suite never ran", and `NOT-RUN` for "deliberately not attempted" — a build
failure is not a test result and must not be reported as one.

## Driving the fan-out

Use the built-in named workflow with one task per target. Paste each complete
brief into its task string; keep the tasks in branch order and give each a
branch-identifying label:

```js
subagent({
  workflow: "parallel",
  async: true,
  args: { tasks: [
    { agent: "worker", label: "Check master", task: "<full master brief>" },
    { agent: "worker", label: "Check openssl-4.1", task: "<full openssl-4.1 brief>" },
  ] },
});
```

Use the same shape for one target. Results are ordered like `args.tasks`; map
them back by position and label, not by an assumed object key. For staged runs,
launch one built-in `parallel` workflow per wave and wait for its native
completion before starting the next wave.

Workers create their own worktrees with `git worktree add -b <unique-name>`, which
DOES write to the shared `.git/config` under `.git/config.lock`. A parallel
fan-out can therefore lose a worker to the same lock error described above. That
is why worker branches use `-b` with a unique name rather than `-B`: a reused name
is refused outright, and a lock collision is at least transient. If a worker
reports `ERROR` on a `worktree add` lock failure, re-run that branch alone; do not
widen the fan-out.

**Do not generate a JavaScript workflow for this fan-out.** In particular, do
not use `workflow: true`, `options.script`, a script file, `runs.all`, or a
top-level `tasks`/`parallel` field. The built-in workflow already implements
exactly this independent-child fan-out. Avoiding generated script is deliberate:
some hosts strip the fenced block required by `workflow: true`, and embedding
shell-heavy briefs in JavaScript template literals causes parser errors. Neither
mechanism is needed here.

After every wave, verify no `chk/*` branch or scratch worktree remains and that
the main checkout's HEAD and branch tips are unchanged.

## Run the FULL test suite on every CLEAN branch

For each target the workers marked `CLEAN`, call **`merge_teeth`**. For a
multi-commit PR pass **every commit in order** via `commits`: a later commit can
rewrite lines an earlier one adds, so picking only the head fails even where the
PR applies cleanly as a unit.

### Teeth runs may be parallel

`merge_teeth` adds its worktree **detached** (`git worktree add --detach`), so
concurrent calls against the same main checkout are safe: no branch is created,
nothing is written to the shared `<main>/.git/config`, and each run owns only its
own `mktemp` scratch root. Fan the teeth runs out.

This was NOT always true. The tool previously used `worktree add -B <branch>`,
which creates a branch and records its upstream in `.git/config` under a single
`.git/config.lock`. Two concurrent teeth runs then raced for that one lock, and
one died with:

```
could not lock config file .git/config: File exists
error: unable to write upstream branch configuration
```

returning `ERROR` / `tests: NOT-RUN`. Measured in practice on a two-target run.
If you see that exact message, the extension is older than the `--detach` fix —
re-run that branch alone, or update the extension. Do not conclude the branch
conflicts or the patch is bad; it is a transient lock, not a test result.

Serialising `merge_teeth` is NOT the workaround: the fix belongs in the tool, so
parallelism stays available.

```
merge_teeth(main=<clone>, branch=<branch>, head_sha=<head>,
            commits=[<all PR commits, oldest first>],
            jobs=<JOBS>, configure_args=<branch-appropriate>,
            ccache=true, ccache_dir=<shared dir outside scratch>)
```

**Omit `test_command`.** Its default is the **full suite**, `make
HARNESS_JOBS=<jobs> test`, which also runs the PR's new test. Do not narrow it
to one recipe (e.g. `TESTS="test_sslapi"`): a PR's own test passing says nothing
about the rest of the tree, and a backport can regress a neighbouring recipe
while its own test stays green. A narrow run hides exactly those regressions.

A `test_command` override is for a deliberate, documented exception only (a
suite that cannot run on the host, e.g. a missing cmocka). Say why in the report
when you narrow it.

Always pass `ccache: true` with an explicit `ccache_dir` (default
`$HOME/.cache/ccache`, the same value the workers used). The tool pins that
`CCACHE_DIR` on every Configure, build and test command, so the teeth check
reuses the workers' cache instead of rebuilding cold. It must live outside the
scratch dir, which gets deleted. Pass `ccache: false` only when ccache is absent
on the host; never pass both ccache and sccache.

Verdicts:

- `PASS` — the **full suite** passes with the patch applied.
- `FAIL` — the full suite fails with the patch applied. Report it as
  **TEST-FAILURES**, name the failing recipes from the tool's log, and do not
  treat it as permission to edit the PR. A FAIL may be the PR's own test or a
  neighbour it regressed — the log distinguishes them.

There is **no reverted-hunk control run**: `PASS` says the suite works with the
fix, not that the new test exercises the patched code path. Say so in the report
— a test that would pass even without the fix looks identical to one with teeth.
If you want that proof, it has to be done by hand; do not claim "has teeth" from
a `PASS`.

If the PR adds no new test, say so. That is worth flagging on its own, and it
does not change the full-suite run.
