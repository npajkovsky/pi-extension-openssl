# Phase 1 — Gating

Read the PR and decide whether it can be merged **at all**. If not, report the
blocker and **STOP**. Do not continue to setup "to gather more information": a
blocked PR needs a human decision, not a worktree.

This phase is cheap (three GET calls, no builds) and must complete before any
worker is spawned. Everything later phases need is collected here so nothing
re-reads the PR.

## Collect

```sh
N=<pr-number>
gh api repos/openssl/openssl/pulls/$N -q '"base=\(.base.ref) head=\(.head.user.login)/\(.head.ref) repo=\(.head.repo.ssh_url) sha=\(.head.sha) state=\(.state) merged=\(.merged) mergeable_state=\(.mergeable_state) commits=\(.commits) labels=\(.labels|map(.name)|join(",")) draft=\(.draft) title=\(.title)"'
gh api repos/openssl/openssl/pulls/$N/files -q '.[] | "\(.status) \(.filename)"'
gh api --paginate "repos/openssl/openssl/pulls/$N/reviews?per_page=100" |
  jq -s 'add | group_by(.user.login) |
         map({user:.[0].user.login, last:(.[-1].state), head:(.[-1].commit_id[0:12])})'
```

Record, as the hand-off to phases 2–4:

- `base`, `head_sha`, `head repo`, `labels`, `title`, `draft`, `mergeable_state`
- the **file list split by status** (phase 2's `paths` / `added_paths`)
- per-reviewer last state and the head SHA it was made against
- every commit, oldest-first

Also fetch the head **by SHA**, never by branch name:

```sh
git fetch <head.repo.ssh_url> <head.sha>
```

And resolve the first commit's real parent — the worker's `git cherry` needs it,
and it is often **not** the PR's `.base.sha`:

```sh
git rev-list --parents -1 <first-commit>
```

## Gate

| condition | verdict | action |
|---|---|---|
| `draft` | **BLOCKED** | report, STOP |
| `hold:` or `waiting-for:` label | **BLOCKED** | report, STOP |
| no `approval: ready to merge` | **BLOCKED** | report, STOP |
| unresolved `CHANGES_REQUESTED` on current head | **BLOCKED** | report, STOP |
| `CHANGES_REQUESTED` on an **older** head, never re-reviewed | **STALE-BLOCK** | report, ask — not a conflict |
| approvals on an **older** head SHA | **STALE-APPROVAL** | report, ask |
| `branch:` label for an unmaintained branch | **STALE-LABEL** | manual PR label fix; not a blocker |
| `state=merged` | **ALREADY-MERGED** | say so, STOP — nothing to plan |
| none of the above | **PROCEED** | go to phase 2 |

Name the blocker precisely and say which kind it is: **review state** or
**conflict**. A stale `CHANGES_REQUESTED` is not a merge conflict and must not be
reported as one.

## Reviewers

Resolve each **approving** GitHub login with the **`osslp` MCP server**, not
`addrev --list`. Measured on this host: `addrev --list` costs **~19 s** per call
(three runs: 20.1/19.0/19.2 s) because it round-trips the network; `find_person`
costs **~100-200 ms** per reviewer, and `group_members(commit)` returns the whole
committer roster in **~187 ms** — roughly **100x** faster. The rosters agree
exactly: all 58 `addrev --list` logins resolve to the 31 people in the `commit`
group (the count differs only because one person has several aliases — Alicja
Kario is both `@akario` and `@tomato42`).

`find_person(id)` takes the GitHub login directly and returns everything needed:

- `tags.rev` — canonical commit-author string, e.g.
  `Jakub Zelenka <jakub.zelenka@openssl.foundation>`;
- `memberof.commit` — whether they are a committer (addrev requires this);
- `person_cla_identities` — active CLA emails (addrev requires a CLA).

The ghmerge argument is **`@<github-login>`**, which addrev explicitly accepts:
"a string starting with @, denoting a reviewer's github ID", with the `@`
stripped before lookup. A `nick` or `rev` tag is **not** the token — never pass a
short nickname to ghmerge. `merge_plan` now rejects non-`@` tokens outright.

**Keep `addrev --list` as the authority, not the fast path.** It gates ghmerge,
so when `find_person` reports `found: false`, or the two disagree, fall back to
`addrev --list` before emitting a command. The MCP view is a snapshot: someone
added or removed between refreshes makes it stale. Note the ambiguity too —
`person_is_member_of` and `person_cla_identities` return empty for "unknown" as
well as "not a member", so `find_person`'s `found: false` is the discriminator.
Never invent a name — a wrong name fails the whole run.

Use all current approvals unless the user names a subset. Every emitted `ghmerge`
carries `--noself`.
