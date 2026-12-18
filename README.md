# OpenSSL Pi tools

Pi extension and skill for reviewing OpenSSL pull requests and preparing
OpenSSL merges. Everything is packaged together so a single `pi install`
provides all commands, agent tools, and the `ossl-merge` skill.

| Resource | Provides | Use |
| --- | --- | --- |
| `extensions/ossl-merge/` | `gh_ready_to_merge_prs`, `gh_single_approval_prs`, `merge_triage`, `merge_teeth`, `merge_plan` tools | PR approval queries and deterministic merge pre-flight mechanics |
| | `/ossl-ready-to-merge`, `/ossl-gh-single-approval` commands | formatted interactive reports |
| `skills/ossl-merge/` | `/skill:ossl-merge` | the four-phase merge pre-flight workflow |

## Dependency: OSSLP

The extension and the skill depend on the OSSLP MCP server:

- <https://github.com/npajkovsky/osslp>

OSSLP is the authority for OpenSSL committer membership (`commit` group) and
reviewer identities. The tools query its `group_members` and `find_person`
tools. They intentionally do not fall back to GitHub `authorAssociation`: that
reports `MEMBER` for far more people than the committer group contains, which
would over-count approvals and misclassify reviewer feedback.

### Configure OSSLP

Build and start the OSSLP MCP server, then register it under the name `osslp`
in `~/.pi/agent/mcp.json` (user) or `.pi/mcp.json` (project). The server name
must be exactly `osslp`.

Streamable HTTP (recommended):

```json
{
  "mcpServers": {
    "osslp": {
      "url": "http://<osslp-host>:8000/",
      "description": "Query OpenSSL personnel, groups, membership and CLA status"
    }
  }
}
```

Start the server with `osslp-mcp-server --http 127.0.0.1:8000` (see the OSSLP
README for build and transport options).

stdio:

```json
{
  "mcpServers": {
    "osslp": {
      "command": "/path/to/osslp/target/release/osslp-mcp-server",
      "args": ["--stdio"],
      "env": { "OSSLP_API_BASE_URL": "https://api.openssl.org" }
    }
  }
}
```

The endpoint is not hardcoded in the extension; it is resolved from the `osslp`
entry (project `.pi/mcp.json` first, then `~/.pi/agent/mcp.json`). Both shapes
work for slash commands as well as agent tools. Agent tool calls reach the
server through the session's `mcp__osslp__group_members` tool via codemode;
slash commands get no tool-execution handle, so they fetch the roster
themselves: over HTTP when the entry has `url`, or by spawning the configured
`command`/`args` for a stdio entry (one child per invocation, killed after the
call). Either way the roster is cached for 24 hours in
`~/.cache/pi-extension-openssl/committers.json`. Without OSSLP, the commands
and tools report that OSSLP is unconfigured instead of guessing committer
status.

The server must expose `group_members` and `find_person`.

### Other requirements

- `gh` CLI authenticated for `openssl/openssl`.
- Git and an OpenSSL clone for `/skill:ossl-merge`.
- A working C toolchain for `merge_teeth` (which builds and runs the full test
  suite); `ccache` is optional.
- `addrev`, `ghmerge`, and `pick-to-branch` from the [OpenSSL tools
  `review-tools/`](https://github.com/openssl/tools/tree/master/review-tools)
  directory on `PATH` for executing the emitted merge plan.

## Install

Install from this repository at a tag, branch, or commit:

```sh
pi install git:github.com/npajkovsky/pi-extension-openssl@<ref>
```

Or install from a local checkout without copying it:

```sh
pi install ~/openssl/pi-extension-openssl
```

Try it for one invocation without changing settings:

```sh
pi -e ~/openssl/pi-extension-openssl
```

Check what is loaded with `pi list`, and run `/reload` in an active Pi session
after updating the package.

## Usage

### Ready-to-merge PRs

```text
/ossl-ready-to-merge [options]
```

With no flags it lists open `openssl/openssl` PRs that carry the
`approval: ready to merge` label, have no `hold:` label, have no standing change
request, are not drafts or conflicting, and have at least two committer
approvals. The authority is `CONTRIBUTING.md`, "The review process"; GitHub's
`mergeStateStatus` is not used.

Useful options:

- `--help` — full usage and options.
- `--blocked` — also list blocked PRs and the reason each is blocked.
- `--ready` — only the ready set (the default).
- `--branch B` — only PRs based on branch `B`.
- `--approver LOGIN` — only PRs approved by `LOGIN`.
- `--drafts` — include draft PRs.
- `--json [PATH]` — full JSON output to stdout, a temp file, or `PATH`.
- `--refresh[=auto|never|incremental|full]`, `--no-fetch`, `--full` — cache
  refresh controls.

The same analysis is exposed to the model as the `gh_ready_to_merge_prs` tool
(pass `blocked=true` to include blocked PRs and reasons).

### Single-approval PRs

```text
/ossl-gh-single-approval [options]
```

Lists open PRs with exactly one standing committer approval and classifies
outstanding reviewer feedback. Each eligible reviewer's latest decision counts:
later comments or pending reviews do not erase an approval, dismissed approvals
do not count, and repeated decisions count once. `clear` means no unresolved
threads or unanswered committer feedback; it is not a merge-readiness verdict.

Useful options:

- `--status all|clear|waiting`
- `--sort oldest|newest|updated|approver`
- `--mine` / `--uncommented` — filter by whether you already commented
- `--counts`, `--all` — approval counts for every PR instead of only single-approval PRs
- `--json [PATH]`, `--json-from-session`
- `--branch`, `--approver`, `--drafts`, `--refresh`, `--no-fetch`, `--full`, `--help`

The same analysis is exposed to the model as the `gh_single_approval_prs` tool.

### Merge pre-flight

```text
/skill:ossl-merge <PR number or URL>
```

The skill runs four gated phases: gate the PR, pick targets from its
`branch:` labels, cherry-check and test each target with `merge_triage` and
`merge_teeth`, then emit a ready-to-run plan with `merge_plan` into
`/tmp/merge-<pr>.sh`.

For example, to pre-flight PR #33828:

```text
/skill:ossl-merge https://github.com/openssl/openssl/pull/33828
```

The plan is output only: it never merges, pushes, or resolves conflicts. A
target that does not cherry-pick is reported as `CONFLICT` with no command. A
`merge_teeth` run applies all PR commits in order to a throwaway worktree,
builds, and runs the full test suite (`make test`) on the target branch.

The tools can also be called directly:

- `merge_triage` — decide target branches from `branch:` labels and settle
  `BLOCKED-DEPENDENCY` without spawning workers.
- `merge_teeth` — run the full test suite on one target branch with the patch
  applied.
- `merge_plan` — write `/tmp/merge-<pr>.sh` with the backport commit count
  derived at runtime.

### Caches

The extension caches data under `~/.cache/pi-extension-openssl/`:

- `open-prs.json` — validated GitHub PR cache (10-minute TTL, incremental refresh).
- `committers.json` — OSSLP `commit` group roster (24-hour TTL).
- `viewer.json` — the authenticated `gh` login used by `--mine` / `--uncommented`.

Reports and JSON payloads are also stored as durable Pi session entries so they
survive restarts and compaction. Delete the cache directory to force a clean
fetch.

## Development

Run the extension tests from the repository root:

```sh
node --experimental-strip-types --test extensions/ossl-merge/test/*.test.ts
```

The host-provided `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`,
and `typebox` packages are declared as `peerDependencies`; they are supplied by
Pi at runtime and are not installed from this repository.
