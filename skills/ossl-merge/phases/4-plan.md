# Phase 4 — Plan

Emit the commands. **The output is a plan, not a merge**: one script the user
runs themselves. Nothing here pushes, merges, rebases a tracked branch, or runs
`ghmerge`/`pick-to-branch`.

Prefer `merge_plan` over assembling the block by hand:

```
merge_plan(pr=<N>, title=<title>, base=<base>,
           base_tip=<recorded tip BEFORE merge>,
           commits=[<all PR commits, oldest first>],
           reviewers=[<@login>...],
           backports=[{branch, verdict, tests, note}],
           blocker=<review blocker>)
```

`reviewers` must be `@<github-login>` tokens (`['@bukka','@esyr']`); the tool
rejects bare nicknames, which would otherwise reach addrev and name the wrong
person.

What it guarantees, so the parent does not have to re-check by hand:

- `<num>` is `NUM=$(git rev-list --count "$BASE_TIP..origin/<base>")` read after
  the push; every backport consumes `"$NUM"`. No literal count anywhere.
- No pre-push count and no pre-push assertion. The only check is
  `[ "$NUM" -lt 1 ]` → refuse (the merge did not land).
- `ghmerge` carries `--noself --nobuild`.
- A `CONFLICT`/`BLOCKED-DEPENDENCY` target gets a comment only, and the
  `gh pr close` line is omitted entirely unless every target landed.
- One opt-in gate, `MERGE_OK=1`; it never calls `gh` at runtime.

If you hand-assemble instead, match all of the above. When the checkout's remotes
are not github.com, every `gh` command needs `--repo openssl/openssl`.

## The plan's parts

1. Header: PR link/title, base, refreshed remote tips, reviewers, verdicts, and
   the base tip as recorded **before** the merge (phase 2).
2. `ghmerge` for the base, always with `--noself` and `--nobuild`:

   ```bash
   # PR #1234 — <title>  (base openssl-3.0; reviewers: @t8m @paulidale)
   ghmerge --noself --nobuild 1234 @t8m @paulidale --target openssl-3.0
   ```

   `--nobuild` because every target was already built and its suite run in phase
   3. Re-running `openssbuild` just repeats that work.

3. Read the landed commit count AFTER the push, then one `pick-to-branch` per
   CLEAN backport using that variable:

   ```bash
   git fetch origin
   NUM=$(git rev-list --count <base-tip-before-merge>..origin/<base>)
   MERGED=$(git rev-parse origin/<base>)
   git log --oneline <base-tip-before-merge>..origin/<base>   # must equal $NUM

   # backport to openssl-4.1 (clean, suite PASS); $NUM commits; refresh first
   git fetch origin && git pull --ff-only && pick-to-branch "$MERGED" 41 "$NUM"
   ```

4. A comment (no command) for every non-clean target, naming the files/commit
   (`CONFLICT`) or the prerequisite (`BLOCKED-DEPENDENCY`), and for every `FAIL`
   test result.

5. Close the PR **only** when every target is `CLEAN` or `ALREADY-APPLIED`, as the
   **last** command, with exactly `Thank you. Merged <branch-list>` — base first,
   then backports in emission order, `ALREADY-APPLIED` included,
   conflicting/blocked branches never listed. Never `--delete-branch`.

   ```bash
   gh pr close 1234 --repo openssl/openssl --comment "Thank you. Merged master, openssl-4.1."
   ```

   **`--repo openssl/openssl` is mandatory on the close**, not conditional on the
   remotes: the plan is usually run from the `openssl-merge` checkout, whose
   remotes do not identify openssl/openssl to `gh`, so a bare `gh pr close` fails
   with "none of the git remotes ... point to a known GitHub host" and the PR
   stays open after every backport landed.

## How `<num>` is decided — read it, do not compute it

`pick-to-branch <id> <target> <num>` cherry-picks the range `$id~$num..$id`, i.e.
`<num>` commits **ending at** `<id>`. Its default is 1, so a multi-commit merge
silently loses every commit but the last.

**Do not derive `<num>` from the PR's commit count.** Plain `ghmerge` REBASES, and
a rebase autosquashes `fixup!`/`squash!` commits, so the landed count is routinely
*smaller* than the PR's commit count. A maintainer may also squash or amend at
will. The only authoritative number is what `origin/<base>` actually gained:

```bash
NUM=$(git rev-list --count <base-tip-before-merge>..origin/<base>)
```

Seen in practice: a 19-commit PR with 15 `fixup!` commits landed as **6**.
Planning `num=19` would have over-picked by 13 on every backport.

| situation | `<num>` |
|---|---|
| `ghmerge --squash` | 1 |
| plain `ghmerge`, all fixups collapse | non-fixup commit count |
| plain `ghmerge`, nothing collapses | PR commit count |
| maintainer squashed/amended | whatever landed |

No row is predictable from the PR alone. Pass `$NUM`, and emit the count command
in the plan so the caller sees the real value.

**Never assert a count BEFORE the push.** After the rebase but before the push,
the local branch is a *candidate*, not the result — ghmerge's own rebase may
already have collapsed fixups, and the maintainer can still autosquash, amend or
reorder. An assertion there aborts valid merges and proves nothing about the
remote. This was got wrong in practice: a pre-push check demanding `AHEAD == 19`
would have aborted a correct 6-commit squash.

A sanity check is fine (`[ "$NUM" -lt 1 ]` → refuse, the merge did not land), but
a mismatch against a predicted number must never be a refusal — there is no
independent source to contradict.

`pick-to-branch` pulls the target but not the source branch, so `git pull
--ff-only` goes first. It is interactive: it prints "Number of commits to pick:
$NUM" and the commit list, then waits. Those must agree with the count above — if
they disagree, abort rather than pick blind.

`pick-to-branch` takes only `34 35 36 40 41 m`. The script maps these by glob on
`*3*4*`, `*3*5*`, `*3*6*`, `*4*0*`, `*4*1*`, `m*`, so `41` is valid. For 3.0/3.3
emit plain git, reusing the same `$NUM` so the count is never hardcoded:

```bash
# backport to openssl-3.0 (clean); pick-to-branch cannot target 3.0
git fetch origin && git checkout --force openssl-3.0 && git pull --ff-only
if [ "$NUM" -eq 1 ]; then
    git cherry-pick -e -x "$MERGED"
else
    git cherry-pick -e -x "$MERGED~$NUM..$MERGED"
fi
```

## Verification

Check these before handing the plan over. Items marked **gate** belong to an
earlier phase; if one fails, go back rather than plan around it.

1. **gate** Phase 1 returned PROCEED: no draft, no hold/waiting label, no missing
   approval, no unresolved `CHANGES_REQUESTED` on the current head. A stale
   block or stale approval was reported as such, not as a conflict.
1a. **gate** Every `branch:` label is accounted for: maintained → worked target;
   unmaintained → stale label needing **manual PR correction** (never silently
   skipped, never worked).
1b. **gate** Every branch that got a worker came from TARGETS — i.e. the PR claims
   it via a `branch: X.Y` label, or it is `base.ref`. Not maintenance, not "the
   bug might be there". A maintained-but-unlabelled branch that received a worker
   is a scope error even when its verdict is informative.
1c. Every reviewer was resolved via `find_person` and emitted as
   `@<github-login>` (not a nickname), with `tags.rev` and a CLA confirmed. Any
   `found: false` login was checked against `addrev --list` before emitting.
2. The report carries the mandatory local-tip line for every target (up-to-date /
   behind N / ahead N / diverged / no local branch), naming lagging branches and
   stating the plan starts from LOCAL tips, not the refreshed origin/ tips. Never
   omitted, even when every branch is up-to-date.
3. Every target has a verdict: CLEAN / ALREADY-APPLIED / CONFLICT /
   BLOCKED-DEPENDENCY / ERROR. `BLOCKED-DEPENDENCY` targets got no worker.
4. Every CLEAN target got a `merge_teeth` result (`PASS`, `FAIL`, or "PR adds no
   test"). The default there is the **full suite**; if `test_command` was
   narrowed, the report says why. `FAIL` appears in the report with its failing
   recipes, and `PASS` is pass/fail only — never proven teeth.
5. If any target is not CLEAN, every worker reports `tests: NOT-RUN` and nothing
   was built anywhere in that run.
6. Every CLEAN target has a command using `$NUM`, and the plan contains the
   `git rev-list --count` that defines it; non-clean targets have comments only.
   Every `ghmerge` has `--noself`.
6a. `<num>` comes from `origin/<base>` after the push — not from the PR's commit
   count, and not from a pre-push assertion. A plan never hardcodes a number its
   own count command could contradict.
6b. `ghmerge` carries `--nobuild` when every target was already built and tested.
7. No `chk/*` branch or scratch worktree remains; the main checkout's HEAD and
   branch tips are unchanged.
8. No merge, push, label, comment, or conflict resolution happened — only GET
   `gh api` calls and throwaway worktrees.
