/**
 * OpenSSL merge-check tools
 *
 * Deterministic mechanics for the ossl-merge skill. These are the
 * parts of the workflow that an LLM should never re-derive by hand:
 *
 *   - merge_triage: one git cat-file pass settling BLOCKED-DEPENDENCY per
 *     target, and remote-tip freshness.
 *   - merge_teeth:  does the FULL test suite pass on the target branch with the patch?
 *   - merge_plan:   emit the ready-to-run bash plan to /tmp, with the commit
 *                   count (backport <num>) derived from the merge mode, never guessed.
 *
 * All three are read-only with respect to the user's tracked branches: they only
 * create and remove throwaway worktrees. Nothing here pushes, merges, or
 * resolves a conflict. merge_plan only writes a script file.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import registerPrApprovals from "./pr-approvals.ts";

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

interface ExecResult {
	stdout: string;
	stderr: string;
	code: number;
}

async function run(
	pi: ExtensionAPI,
	cmd: string,
	args: string[],
	opts: { cwd?: string; timeout?: number; signal?: AbortSignal } = {},
): Promise<ExecResult> {
	try {
		const r = await pi.exec(cmd, args, {
			cwd: opts.cwd,
			timeout: opts.timeout ?? 120_000,
			...(opts.signal ? { signal: opts.signal } : {}),
		});
		return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", code: r.code ?? 0 };
	} catch (err) {
		return { stdout: "", stderr: String(err), code: 1 };
	}
}

async function git(pi: ExtensionAPI, cwd: string, args: string[], timeout?: number) {
	return run(pi, "git", args, { cwd, timeout });
}

function tmpRoot(tag: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), `${tag}.`));
}

/**
 * Best-effort cleanup: never leave a chk/* branch or worktree behind.
 *
 * `branch` is optional: merge_teeth now uses a DETACHED worktree (see below), so
 * there is no branch to delete. `git branch -D <name>` on a name that does not
 * exist would only add noise to the log.
 */
async function cleanup(pi: ExtensionAPI, main: string, dir: string, branch?: string) {
	await git(pi, main, ["worktree", "remove", "--force", dir]);
	if (branch) await git(pi, main, ["branch", "-D", branch]);
	try {
		if (dir.startsWith(os.tmpdir())) fs.rmSync(path.dirname(dir), { recursive: true, force: true });
	} catch {
		/* best effort */
	}
}

/**
 * Reap chk/* branches and scratch worktrees left behind by an interrupted or
 * crashed run. A stale `chk/*` branch still checked out by an old worktree used
 * to make `git worktree add -B <same name>` fail, and a worker that carries on
 * after that failure picks into the MAIN checkout instead. Prune first so a
 * re-run never inherits the previous run's debris.
 *
 * merge_teeth now adds its worktree DETACHED, so it never creates a branch at
 * all; `chk/teeth-*` branches are only debris from an older version of this
 * tool and are still swept up here. Pruning the worktree directories is what
 * matters now.
 */
async function reapStale(pi: ExtensionAPI, main: string) {
	const listed = await git(pi, main, ["worktree", "list", "--porcelain"]);
	const stale: string[] = [];
	let current = "";
	for (const line of listed.stdout.split("\n")) {
		if (line.startsWith("worktree ")) current = line.slice("worktree ".length).trim();
		else if (line.startsWith("branch refs/heads/chk/")) stale.push(current);
		// A detached teeth worktree has no `branch ` line, so identify it by its
		// tmpdir path rather than by a branch it never had.
		else if (line === "detached" && current.startsWith(os.tmpdir())) stale.push(current);
	}
	for (const dir of stale) {
		if (dir.startsWith(os.tmpdir())) {
			await git(pi, main, ["worktree", "remove", "--force", dir]);
			try {
				fs.rmSync(path.dirname(dir), { recursive: true, force: true });
			} catch {
				/* best effort */
			}
		}
	}
	// Delete only branches this tooling created: those pointing into a tmpdir
	// worktree, or carrying the pr/teeth naming pattern. A hand-made `chk/*`
	// branch is the user's work and must not be destroyed by a re-run.
	const owned = (name: string) => /^chk\/(?:pr\d+-|teeth-)/.test(name);
	const branches = await git(pi, main, ["branch", "--list", "--format=%(refname:short)", "chk/*"]);
	for (const name of branches.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
		if (!owned(name)) continue;
		await git(pi, main, ["branch", "-D", name]);
	}
	await git(pi, main, ["worktree", "prune"]);
	return stale.length;
}

/**
 * A branch name git refuses to reuse because another worktree owns it would make
 * `worktree add -B` fail. Detect that up front and refuse, rather than proceeding
 * in whatever directory the shell happens to be in.
 *
 * merge_teeth no longer adds branches (its worktree is detached), so this guards
 * only callers that still name a branch; kept exported for that use.
 */
async function branchInUse(pi: ExtensionAPI, main: string, branch: string): Promise<boolean> {
	const listed = await git(pi, main, ["worktree", "list", "--porcelain"]);
	return listed.stdout.split("\n").some((l) => l.trim() === `branch refs/heads/${branch}`);
}

// ---------------------------------------------------------------------------
// maintained-branch allowlist
// ---------------------------------------------------------------------------

/**
 * Maintained branches — the single allowlist, used ONLY to detect stale labels.
 *
 * A remote ref existing proves nothing: origin/openssl-3.1 and
 * origin/openssl-3.2 exist but are end-of-life. Anything not in this set is
 * NOT-TARGET, full stop: there is no separate EOL list to keep in sync, so an
 * EOL release is dropped simply by being absent. Revise this set when a
 * release line opens or closes.
 *
 * IMPORTANT: membership in this set is NOT a scope signal. It never decides
 * which branches get worked — that comes from the PR's `branch:` labels, passed
 * in via `labels`. This set exists so a PR labelled for an EOL branch can be
 * reported as a STALE LABEL needing manual PR correction, rather than silently
 * skipped. A maintained branch the PR did not label is simply not a target.
 */
const MAINTAINED = new Set([
	"master",
	"openssl-4.1",
	"openssl-4.0",
	"openssl-3.5"
]);

// ---------------------------------------------------------------------------
// merge_triage
// ---------------------------------------------------------------------------

const TriageParams = Type.Object({
	main: Type.String({ description: "Absolute path to the OpenSSL clone (main checkout)" }),
	targets: Type.Array(Type.String(), {
		description: "Candidate target branches, e.g. ['master','openssl-3.4']",
	}),
	paths: Type.Array(Type.String(), {
		description:
			"Paths the patch MODIFIES. Only pass modified paths here; added files are " +
			"absent from every target by definition and are handled via added_paths.",
	}),
	added_paths: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Paths the patch ADDS. These are never a dependency check: an added file " +
				"cannot exist on a target, and its absence does not block the backport. " +
				"Pass them only for reporting.",
		}),
	),
	head_sha: Type.Optional(Type.String({ description: "PR head SHA, to report freshness" })),
	base: Type.Optional(
		Type.String({
			description:
				"The PR's base.ref. Always target #1 regardless of labels, and the only " +
				"branch that counts as master when master is not labelled.",
		}),
	),
	labels: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"The PR's `branch:` labels, e.g. ['branch: master','branch: 4.1']. These are the " +
				"WHOLE scope: a branch is a target only if labelled (or is base.ref). Omit only " +
				"when the caller genuinely wants the unscoped candidate view.",
		}),
	),
	refresh: Type.Optional(
		Type.Boolean({ description: "Run `git fetch origin` first (default true)" }),
	),
});

/** "branch: 4.1" -> "openssl-4.1"; "branch: master" -> "master". */
function labelToBranch(label: string): string {
	const m = /^branch:\s*(.+)$/.exec(label.trim());
	if (!m) return "";
	const v = m[1].trim();
	if (v === "master" || v === "main") return "master";
	return `openssl-${v}`;
}

interface TargetRow {
	branch: string;
	maintained: boolean;
	reason: string;
	remoteTip: string;
	tipDate: string;
	versionDatDate: string;
	missing: string[];
	added: string[];
	owners: Record<string, string>;
	verdict: string;
	// Local branch tip, when the branch exists locally. The plan's commands
	// start from the user's LOCAL tips, so a local branch that fetch did not
	// fast-forward is a real divergence worth reporting, not an internal detail.
	localTip: string;
	localState: string; // "up-to-date" | "behind N" | "ahead N" | "diverged (ahead A, behind B)" | "" when absent
	notFastForwarded: boolean;
	// Scope. `labelled` is the ONLY thing that makes a branch a target; `maintained`
	// never does. When `labels` was passed, `verdict` becomes TARGET / STALE-LABEL /
	// NOT-TARGET so the caller cannot mistake a maintained-but-unlabelled branch
	// for work to do.
	labelled: boolean;
	isBase: boolean;
}

async function triage(pi: ExtensionAPI, params: any, signal?: AbortSignal) {
	const main: string = params.main;
	const doRefresh = params.refresh !== false;
	const notes: string[] = [];

	if (doRefresh) {
		const f = await git(pi, main, ["fetch", "origin"], 300_000);
		notes.push(f.code === 0 ? "git fetch origin: ok" : `git fetch origin FAILED: ${f.stderr.trim()}`);
	}

	const rows: TargetRow[] = [];
	// Labels decide scope. Hoisted above the loop: the per-branch checks below
	// read it, and a const declared later would be a temporal-dead-zone error.
	const scopeByLabels = Array.isArray(params.labels) && params.labels.length > 0;
	const labelledBranches = (params.labels ?? []).map(labelToBranch).filter(Boolean);

	for (const branch of params.targets as string[]) {
		const row: TargetRow = {
			branch,
			maintained: MAINTAINED.has(branch),
			reason: "",
			remoteTip: "",
			tipDate: "",
			versionDatDate: "",
			missing: [],
			added: [],
			owners: {},
			verdict: "",
			localTip: "",
			localState: "",
			notFastForwarded: false,
			labelled: false,
			isBase: false,
		};

		// Scope from the PR's labels, NOT from MAINTAINED. This is decided here so
		// the caller never has to reason about it: `labelled` (or base) makes a
		// target; MAINTAINED only turns a labelled-but-unmaintained branch into a
		// STALE LABEL that must be corrected on the PR by hand.
		row.isBase = params.base === branch;
		row.labelled = row.isBase || labelledBranches.includes(branch);

		// does the remote ref exist at all?
		const hasRef = await git(pi, main, ["rev-parse", "--verify", "--quiet", `origin/${branch}`]);
		if (hasRef.code !== 0) {
			row.maintained = false;
			row.reason = "no remote ref: not a target";
			row.verdict = "NOT-TARGET";
			rows.push(row);
			continue;
		}

		if (!MAINTAINED.has(branch)) {
			row.maintained = false;
			// A labelled branch that is not maintained is a STALE LABEL on the PR,
			// needing manual correction. Unlabelled + unmaintained is just nothing.
			row.reason = row.labelled
				? "labelled but not maintained: STALE LABEL, correct it on the PR by hand"
				: "not in the maintained-branch list: not a target";
			row.verdict = row.labelled ? "STALE-LABEL" : "NOT-TARGET";
			rows.push(row);
			continue;
		}

		// Maintained but unlabelled: explicitly not a target. Do not report this as
		// "pending a decision" — the PR did not claim it, so there is nothing to do.
		if (scopeByLabels && !row.labelled) {
			row.reason = "maintained but unlabelled: the PR does not claim this branch";
			row.verdict = "NOT-TARGET";
			row.localTip = "";
			row.localState = "";
			rows.push(row);
			continue;
		}

		// freshness + evidence of activity
		const tip = await git(pi, main, ["log", "-1", "--format=%h %ad", "--date=short", `origin/${branch}`]);
		const [tipSha, tipDate] = tip.stdout.trim().split(/\s+/);
		row.remoteTip = tipSha ?? "";
		row.tipDate = tipDate ?? "";

		const vd = await git(pi, main, [
			"log", "-1", "--format=%ad", "--date=short", `origin/${branch}`, "--", "VERSION.dat",
		]);
		row.versionDatDate = vd.stdout.trim();

		// Local tip, so the report always states whether the commands' starting
		// point (the user's local branch) actually equals what was triaged.
		// `git fetch` updates origin/<branch> but never moves a local branch, so
		// a local branch left behind by an earlier pull is the normal case.
		const localRef = await git(pi, main, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
		if (localRef.code === 0) {
			row.localTip = (await git(pi, main, ["rev-parse", "--short", branch])).stdout.trim();
			const lr = await git(pi, main, ["rev-list", "--left-right", "--count", `${branch}...origin/${branch}`]);
			const [aheadS, behindS] = lr.stdout.trim().split(/\s+/);
			const ahead = Number(aheadS);
			const behind = Number(behindS);
			if (lr.code !== 0 || !Number.isFinite(ahead) || !Number.isFinite(behind)) {
				// never report a state we could not compute as "up-to-date"
				row.localState = "state unknown (rev-list failed)";
				row.notFastForwarded = true;
			} else if (ahead === 0 && behind === 0) {
				row.localState = "up-to-date";
			} else if (ahead === 0) {
				row.localState = `behind ${behind}`;
				row.notFastForwarded = true;
			} else if (behind === 0) {
				row.localState = `ahead ${ahead}`;
				row.notFastForwarded = true;
			} else {
				row.localState = `diverged (ahead ${ahead}, behind ${behind})`;
				row.notFastForwarded = true;
			}
		} else {
			row.localState = "no local branch";
		}

		// the one-pass dependency triage.
		// ONLY modified paths can indicate BLOCKED-DEPENDENCY. An ADDED path is
		// absent from every target by definition, so treating it as a dependency
		// marks every PR that adds a file as fully blocked - including its own
		// base branch. That is the bug this distinction exists to prevent.
		for (const p of params.paths as string[]) {
			const exists = await git(pi, main, ["cat-file", "-e", `origin/${branch}:${p}`]);
			if (exists.code !== 0) {
				row.missing.push(p);
				const owner = await git(pi, main, [
					"log", "-1", "--format=%h %s", `origin/${branch}`, "--", p,
				]);
				row.owners[p] = owner.stdout.trim() || "(never existed on this branch)";
			}
		}

		// added paths are reported, never counted as dependencies
		for (const p of (params.added_paths ?? []) as string[]) {
			row.added.push(p);
		}

		row.verdict = row.missing.length > 0 ? "BLOCKED-DEPENDENCY" : "NEEDS-CHERRY-CHECK";
		rows.push(row);
	}

	// human-readable table
	const lines: string[] = [];
	lines.push("| branch | labelled | maintained | remote tip | local tip | local state | VERSION.dat | verdict |");
	lines.push("|---|---|---|---|---|---|---|---|");
	for (const r of rows) {
		const scope = r.isBase ? "base" : r.labelled ? "yes" : "no";
		const maint = r.maintained ? "yes" : "no";
		lines.push(
			`| ${r.branch} | ${scope} | ${maint} | ${r.remoteTip || "-"} ${r.tipDate} | ${r.localTip || "-"} | ${r.localState || "-"} | ${r.versionDatDate || "-"} | ${r.verdict} |`,
		);
	}
	for (const r of rows) {
		if (r.reason) lines.push(`  ${r.branch}: ${r.reason}`);
	}
	for (const r of rows) {
		for (const p of r.missing) {
			lines.push(`  MISSING on ${r.branch}: ${p} — owner: ${r.owners[p]}`);
		}
	}

	// Always state the local/remote divergence, even when there is none. The
	// emitted commands start from the user's local tips, so "not fast-forwarded"
	// is not an internal detail: it is the gap between what was triaged (origin/)
	// and what the plan will actually start from.
	const stale = rows.filter((r) => r.notFastForwarded && r.localTip);

	if (stale.length > 0) {
		const parts = stale.map((r) => `${r.branch} (${r.localState})`);
		lines.push(
			"",
			`NOT FAST-FORWARDED: ${parts.join(", ")} — \`git fetch\` moves origin/*, never a local branch.`,
			"The plan's commands start from these LOCAL tips, not the refreshed origin/ tips above.",
			"Fast-forward the local branches (or let the plan's \`git pull --ff-only\` do it) before merging.",
		);
	} else if (rows.some((r) => r.localTip)) {
		lines.push("", "All local target branches are up-to-date with origin/; the plan starts from these local tips.");
	}
	if (notes.length) lines.push("", ...notes);

	return {
		table: lines.join("\n"),
		rows,
		blocked: rows.filter((r) => r.verdict === "BLOCKED-DEPENDENCY").map((r) => r.branch),
		remaining: rows.filter((r) => r.verdict === "NEEDS-CHERRY-CHECK").map((r) => r.branch),
		staleLabels: rows.filter((r) => r.verdict === "STALE-LABEL").map((r) => r.branch),
		notTarget: rows.filter((r) => r.verdict === "NOT-TARGET").map((r) => r.branch),
		// Same verdict block the other tools emit, so triage rows and cherry-check /
		// teeth rows concatenate into one report without translating between formats.
		verdictRows: rows.map((r): VerdictRow => {
			const scope = r.isBase ? "base branch" : r.labelled ? "labelled" : "unlabelled";
			const note =
				r.verdict === "NEEDS-CHERRY-CHECK"
					? `${scope}; cherry-check and teeth still to run`
					: r.verdict === "BLOCKED-DEPENDENCY"
						? `${scope}; missing on branch: ${r.missing.join(", ")}`
						: `${scope}, ${r.maintained ? "maintained" : "not maintained"}; no worker, no command`;
			return { branch: r.branch, verdict: r.verdict, tests: "NOT-APPLICABLE", notes: note };
		}),
		notFastForwarded: stale.map((r) => ({ branch: r.branch, localTip: r.localTip, localState: r.localState })),
	};
}

// ---------------------------------------------------------------------------
// merge_teeth
// ---------------------------------------------------------------------------

const TeethParams = Type.Object({
	main: Type.String({ description: "Absolute path to the OpenSSL clone (main checkout)" }),
	branch: Type.String({ description: "Target branch to test, e.g. openssl-3.4" }),
	head_sha: Type.String({ description: "PR head SHA (or merged SHA for post-merge verification)" }),
	commits: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Commits to apply in order, oldest first. For a multi-commit PR pass ALL of them: " +
				"later commits often rewrite lines an earlier commit introduces, so picking only " +
				"the head fails even where the PR applies cleanly as a unit. Omit to pick just head_sha.",
		}),
	),
	test_command: Type.Optional(Type.String({
		description:
			"Override for the test command, run from the build dir. Must exit non-zero on failure. " +
			"Omit for the default: the FULL test suite (`make HARNESS_JOBS=<jobs> test`), which also " +
			"covers the PR's new test. Narrow it only for a deliberate, documented exception.",
	})),
	test_timeout_sec: Type.Optional(Type.Number({
		description: "Timeout for the test command (default 3600 = 1h; a full OpenSSL suite takes ~3-30 min).",
	})),
	configure_args: Type.Optional(Type.String({
		description: "Extra Configure args, e.g. '--with-cmocka-lib=/usr/lib64 --with-cmocka-include=/usr/include'",
	})),
	jobs: Type.Optional(Type.Number({ description: "Parallel jobs (default 2)" })),
	ccache: Type.Optional(
		Type.Boolean({
			description:
				"Use the ccache wrapper (default true). One shared CCACHE_DIR is pinned for " +
				"every build so workers and teeth checks reuse the same cache; pass false only " +
				"when ccache is absent.",
		}),
	),
	ccache_dir: Type.Optional(
		Type.String({
			description:
				"Shared ccache directory (default $HOME/.cache/ccache). Must live outside the " +
				"scratch dir, which is deleted.",
		}),
	),
});

type TeethVerdict = "PASS" | "FAIL" | "ERROR";

async function teeth(pi: ExtensionAPI, params: any, signal?: AbortSignal) {
	const main: string = params.main;
	const branch: string = params.branch;
	const jobs: number = params.jobs ?? 2;
	const useCcache = params.ccache !== false;

	const scratch = tmpRoot(`teeth-${branch.replace(/\//g, "-")}`);
	const work = path.join(scratch, branch);
	const log: string[] = [];

	let verdict: TeethVerdict = "ERROR";
	let postFix = -1;
	let detail = "";
	let ccacheBefore = "";
	let ccacheAfter = "";

	const cc = useCcache ? "ccache gcc" : "gcc";
	// pi.exec has no env option, so CCACHE_DIR is pinned per command instead.
	// A shared cache outside the scratch dir is what makes rebuilds cheap.
	const ccacheDir =
		params.ccache_dir || process.env.CCACHE_DIR || path.join(os.homedir(), ".cache/ccache");
	const withEnv = useCcache
		? (cmd: string) => `CCACHE_DIR=${JSON.stringify(ccacheDir)} ${cmd}`
		: (cmd: string) => cmd;

	const step = async (label: string, cmd: string, args: string[], timeout = 900_000) => {
		// Run through a shell so CCACHE_DIR actually reaches the compiler.
		const quoted = [cmd, ...args].map((a) => JSON.stringify(a)).join(" ");
		const r = await run(pi, "bash", ["-lc", withEnv(quoted)], { cwd: work, timeout, signal });
		log.push(`--- ${label}: exit=${r.code}`);
		if (r.code !== 0) {
			const tail = (r.stderr || r.stdout).trim().split("\n").slice(-6).join("\n");
			if (tail) log.push(tail);
		}
		return r;
	};

	try {
		// Never inherit a previous run's debris: a stale chk/* branch checked out by
		// an old worktree is exactly what makes `worktree add -B` fail.
		await reapStale(pi, main);
		// DETACHED worktree, deliberately, so parallel merge_teeth calls are safe.
		//
		// `worktree add -b/-B <branch>` creates a branch AND writes its upstream into
		// the SHARED <main>/.git/config under a single .git/config.lock. Two concurrent
		// teeth runs then race for that one lock: one wins, the other dies with
		// `could not lock config file .git/config: File exists` and returns ERROR.
		// Measured in practice: a parallel master + openssl-3.5 run failed exactly so.
		//
		// `--detach` writes no branch, no upstream and no config entry, so the shared
		// lock is never touched. Each run owns only its own scratch dir under a unique
		// mktemp root, which is what actually makes the runs independent. `-B`'s old
		// justification (a timestamped branch name avoiding reuse) is moot here: there
		// is no name to collide on.
		const added = await git(pi, main, ["worktree", "add", "-q", "--detach", work, `origin/${branch}`]);
		if (added.code !== 0) {
			detail = `worktree add failed: ${added.stderr.trim()}`;
			return { verdict, postFix, detail, log: log.join("\n"), ccacheBefore, ccacheAfter };
		}
		// Verify we actually got the scratch worktree before picking into it. Without
		// this, a failed add leaves cwd on the MAIN checkout and the picks land there.
		// HEAD is detached, so compare the COMMIT id against origin/<branch> rather
		// than asking for a branch name (--abbrev-ref would answer "HEAD").
		const want = await git(pi, main, ["rev-parse", `origin/${branch}`]);
		const head = await git(pi, work, ["rev-parse", "HEAD"]);
		if (want.code !== 0 || head.code !== 0 || head.stdout.trim() !== want.stdout.trim()) {
			detail =
				`worktree sanity check failed (HEAD=${head.stdout.trim()} want=${want.stdout.trim()}); ` +
				"not picking into an unverified dir";
			return { verdict, postFix, detail, log: log.join("\n"), ccacheBefore, ccacheAfter };
		}

		// apply the patch under test. Multi-commit PRs must be picked as a unit,
		// in order: a later commit can depend on lines an earlier one adds, so
		// picking only the head fails even though the whole PR applies cleanly.
		const commits: string[] =
			(params.commits as string[] | undefined)?.length ? params.commits : [params.head_sha];
		for (const c of commits) {
			const pick = await git(pi, work, ["cherry-pick", "-x", c], 900_000);
			log.push(`--- cherry-pick ${c.slice(0, 12)}: exit=${pick.code}`);
			if (pick.code !== 0) {
				await git(pi, work, ["cherry-pick", "--abort"]);
				detail =
					`cherry-pick ${c.slice(0, 12)} did not apply cleanly; teeth check meaningless ` +
					`(this is a CONFLICT, not a teeth result)`;
				return { verdict: "ERROR", postFix, detail, log: log.join("\n"), ccacheBefore, ccacheAfter };
			}
		}

		// build with the fix
		const cfg = await step("Configure", "./Configure", [
			...(params.configure_args ? params.configure_args.split(/\s+/).filter(Boolean) : []),
			`CC=${cc}`,
		]);
		if (cfg.code !== 0) {
			detail = "Configure failed; report BUILD-SKIPPED rather than guessing options";
			return { verdict: "ERROR", postFix, detail, log: log.join("\n"), ccacheBefore, ccacheAfter };
		}
		if (useCcache) {
			const s = await run(pi, "bash", ["-lc", withEnv("ccache -s")], { cwd: work });
			ccacheBefore = (s.stdout.match(/Hits:.*|Misses:.*/g) ?? []).slice(0, 2).join(" / ");
		}
		await step("build_generated", "make", [`-sj${jobs}`, "build_generated"]);
		const build = await step("build", "make", [`-sj${jobs}`]);
		if (build.code !== 0) {
			detail = "build failed with the fix applied; this is TEST-FAILURES/BUILD-FAILURES, not a teeth verdict";
			return { verdict: "ERROR", postFix, detail, log: log.join("\n"), ccacheBefore, ccacheAfter };
		}

		// Run the FULL suite with the fix applied (no control run). The full suite is
		// the default because a PR's new test passing says nothing about the rest of
		// the tree: a backport can break a neighbouring recipe (TLS record layer,
		// sslapitest neighbours) while its own test stays green. A narrow
		// TESTS="..." run hides exactly those regressions.
		const testCmd: string =
			params.test_command || `make HARNESS_JOBS=${jobs} test`;
		const suite = !params.test_command;
		const post = await run(pi, "bash", ["-lc", withEnv(testCmd)], {
			cwd: work, timeout: (params.test_timeout_sec ?? 3600) * 1000, signal,
		});
		postFix = post.code;
		log.push(`--- ${suite ? "FULL test suite" : "test command"} WITH fix: exit=${postFix}`);
		// OpenSSL's test harness prints a Result line and a failing-recipes list.
		const resultLine = (post.stdout + "\n" + post.stderr)
			.split("\n")
			.filter((l) => /^Result:|^Files=|^Tests=|failing recipes|\.t \.\.\. FAILED/i.test(l))
			.slice(0, 20);
		if (resultLine.length) log.push(...resultLine);

		verdict = postFix === 0 ? "PASS" : "FAIL";
		detail =
			verdict === "PASS"
				? `${suite ? "FULL test suite" : "test command"} passes with the patch applied ` +
					`(pass/fail only: no reverted-hunk control run)`
				: `${suite ? "FULL test suite" : "test command"} FAILS with the patch applied: ` +
					(suite
						? "either the PR's test or another recipe regressed — read the failing recipes in the log"
						: "the PR does not fix what its test checks");

		if (useCcache) {
			const s = await run(pi, "bash", ["-lc", withEnv("ccache -s")], { cwd: work });
			ccacheAfter = (s.stdout.match(/Hits:.*|Misses:.*/g) ?? []).slice(0, 2).join(" / ");
		}
		return { verdict, postFix, detail, log: log.join("\n"), ccacheBefore, ccacheAfter };
	} finally {
		// No branch to delete: the worktree is detached. cleanup() takes the branch
		// as optional precisely for this case.
		await cleanup(pi, main, work);
	}
}

// ---------------------------------------------------------------------------
// merge_plan
// ---------------------------------------------------------------------------

const PlanParams = Type.Object({
	pr: Type.Number({ description: "PR number" }),
	title: Type.Optional(Type.String({ description: "PR title, for the script header" })),
	base: Type.String({ description: "Base branch (target #1), e.g. master" }),
	base_tip: Type.String({
		description:
			"Remote tip of the base branch BEFORE the merge (full or short SHA). Required: it is the " +
			"left-hand side of every commit count, and cannot be recovered after the merge lands.",
	}),
	commits: Type.Optional(
		Type.Array(Type.String(), {
			description: "PR commits, oldest first. The commit count is derived from this length.",
		}),
	),
	commit_count: Type.Optional(Type.Number({ description: "PR commit count, if commits[] is omitted" })),
	merge_mode: Type.Optional(
		Type.String({
			description:
				"'rebase' (plain ghmerge, default) or 'squash' (ghmerge --squash). Determines <num>.",
		}),
	),
	reviewers: Type.Array(Type.String(), {
		description:
			"Reviewers as '@<github-login>' tokens, e.g. ['@bukka','@esyr'], resolved via find_person. " +
			"addrev accepts a leading-'@' GitHub handle; bare nicknames are rejected.",
	}),
	backports: Type.Optional(
		Type.Array(
			Type.Object({
				branch: Type.String({ description: "e.g. openssl-3.5" }),
				verdict: Type.String({ description: "CLEAN | ALREADY-APPLIED | CONFLICT | BLOCKED-DEPENDENCY | ERROR" }),
				tests: Type.Optional(Type.String({ description: "PASS | TEST-FAILURES | NOT-RUN" })),
				note: Type.Optional(Type.String({ description: "conflicting files / missing prerequisite" })),
			}),
		),
	),
	blocker: Type.Optional(
		Type.String({
			description:
				"Review-state blocker (e.g. unresolved CHANGES_REQUESTED). Recorded in the header and " +
				"guarded at runtime: the script refuses to proceed while it is set.",
		}),
	),
	output: Type.Optional(
		Type.String({ description: "Output path (default /tmp/merge-<pr>.sh). Must be under /tmp." }),
	),
});

/**
 * `pick-to-branch` maps its <target> argument by glob, so only these forms work.
 */
const PICK_TARGETS: Record<string, string> = {
	"openssl-3.4": "34",
	"openssl-3.5": "35",
	"openssl-3.6": "36",
	"openssl-4.0": "40",
	"openssl-4.1": "41",
	master: "m",
};

/**
 * Commit count the base merge puts on the branch.
 *
 * This is the single most error-prone number in the whole workflow, so it is
 * derived here rather than by hand:
 *   - squash: exactly 1, regardless of PR commits.
 *   - rebase (plain ghmerge): one per PR commit.
 * A rebase can still autosquash `fixup!` commits and land fewer than the PR
 * commit count, which is why the emitted script re-derives the real number at
 * runtime and refuses to backport if it disagrees.
 */
function commitCount(params: any): { num: number; mode: string } {
	const mode = params.merge_mode === "squash" ? "squash" : "rebase";
	const prCommits: number = params.commits?.length ?? params.commit_count ?? 0;
	if (mode === "squash") return { num: 1, mode };
	return { num: prCommits, mode };
}

/**
 * addrev accepts a GitHub handle with a leading '@' ("a string starting with @,
 * denoting a reviewer's github ID", stripped before lookup). That is the form
 * the skill resolves via find_person, so assert it here: a bare nickname would
 * reach addrev and either silently name the wrong person or fail the whole run.
 * Reviewers must be ['@bukka','@esyr'], not ['bukka','esyr'] or ['Jakub','esyr'].
 */
function assertReviewerTokens(reviewers: string[]) {
	for (const r of reviewers) {
		if (!/^@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(r)) {
			throw new Error(
				`reviewer ${JSON.stringify(r)} is not a '@<github-login>' token. ` +
					"Resolve it with find_person and pass @login, never a nickname or a rev tag.",
			);
		}
	}
}

/**
 * One verdict vocabulary for every tool in this extension.
 *
 * The phase files already fix the words (TARGETS / NEEDS-CHERRY-CHECK /
 * BLOCKED-DEPENDENCY / STALE-LABEL / NOT-TARGET in setup, CLEAN / ALREADY-APPLIED /
 * CONFLICT / BLOCKED-DEPENDENCY / ERROR in check, PASS / FAIL in teeth). What was
 * missing is a stable SHAPE: each tool used to print its own ad-hoc lines, so the
 * caller had to know three formats to compare verdicts across targets. Every tool
 * now ends its output with the same key: value block, in the same order, one row
 * per branch, so a report can be assembled by concatenation.
 *
 * Keys, always present and always in this order:
 *   branch: <branch or "-" for a run-level verdict>
 *   verdict: <upper-case token from the tables above>
 *   tests: <PASS | FAIL | TEST-FAILURES <recipes> | NOT-RUN <reason> | NOT-APPLICABLE>
 *   notes: <one line>
 */
type VerdictRow = { branch: string; verdict: string; tests: string; notes: string };

function verdictBlock(rows: VerdictRow[]): string {
	return rows
		.map((r) =>
			[
				`branch: ${r.branch || "-"}`,
				`verdict: ${r.verdict}`,
				`tests: ${r.tests || "NOT-APPLICABLE"}`,
				`notes: ${(r.notes || "-").replace(/\s*\n\s*/g, " ")}`,
			].join("\n"),
		)
		.join("\n\n");
}

/**
 * Plan rows: the base always lands (ghmerge runs against it), so it is CLEAN;
 * each backport carries its own verdict. This is the same block triage and teeth
 * emit, one row per branch, so the three tools read alike end to end.
 */
function planVerdictRows(params: any): VerdictRow[] {
	const backports: any[] = params.backports ?? [];
	const rows: VerdictRow[] = [
		{
			branch: params.base,
			verdict: "CLEAN",
			tests: "NOT-APPLICABLE",
			notes: `base branch; merged by ghmerge${params.blocker ? "; BLOCKED: " + params.blocker : ""}`,
		},
	];
	for (const b of backports) {
		rows.push({
			branch: b.branch,
			verdict: b.verdict,
			tests: b.tests || (b.verdict === "CLEAN" || b.verdict === "ALREADY-APPLIED" ? "NOT-RUN" : "NOT-APPLICABLE"),
			notes: b.note || (b.verdict === "CLEAN" ? "backported" : "comment only; no pick command"),
		});
	}
	return rows;
}

function emitPlan(params: any): { script: string; output: string; num: number; mode: string } {
	const pr: number = params.pr;
	const base: string = params.base;
	const baseTip: string = params.base_tip;
	const { num, mode } = commitCount(params);
	const reviewers: string[] = params.reviewers;
	assertReviewerTokens(reviewers);
	const backports: any[] = params.backports ?? [];

	const output = params.output || `/tmp/merge-${pr}.sh`;
	if (!path.resolve(output).startsWith("/tmp/")) {
		throw new Error(`refusing to write outside /tmp: ${output}`);
	}

	const clean = backports.filter((b) => b.verdict === "CLEAN");
	const already = backports.filter((b) => b.verdict === "ALREADY-APPLIED");
	const blocked = backports.filter((b) => b.verdict !== "CLEAN" && b.verdict !== "ALREADY-APPLIED");
	const allGreen = blocked.length === 0;

	const landed = [base, ...backports.filter((b) => clean.includes(b) || already.includes(b)).map((b) => b.branch)];

	const L: string[] = [];

	L.push(
		"#!/usr/bin/env bash",
		"# Generated by the ossl-merge extension (merge_plan). Review before running.",
		"# This script merges and pushes. It never resolves a conflict: on any failure it stops.",
		"set -euo pipefail",
		"",
		`# PR #${pr}${params.title ? ` — ${params.title}` : ""}`,
		`# base:      ${base}`,
		`# base tip:  ${baseTip}   (recorded BEFORE the merge; drives every commit count)`,
		`# commits:   ${num} on the PR branch; the LANDED count is read in step 3, never predicted`,
		`#            (fixup!/squash! collapse on rebase; maintainers may squash/amend)`,
		`# reviewers: ${reviewers.join(" ")}`,
		"#",
		"# verdicts:",
	);
	for (const b of backports) {
		L.push(`#   ${b.branch.padEnd(14)} verdict: ${b.verdict}${b.tests ? `   tests: ${b.tests}` : ""}`);
	}
	if (!backports.length) L.push("#   (no backports)");
	L.push("#");
	if (params.blocker) {
		L.push(
			`# BLOCKER: ${params.blocker}`,
			"#   Gate: this script does nothing until re-run with MERGE_OK=1.",
		);
	}
	L.push("");

	// --- review gate: one explicit opt-in, no API call ---
	// `gh pr view` is fragile here (the clone's remotes may not be GitHub URLs) and
	// an API round-trip in `set -e` is a new failure mode. A single opt-in variable
	// is the whole gate; the review state itself is recorded in the header.
	L.push("# --- step 0: opt-in gate -------------------------------------------------");
	if (params.blocker) {
		L.push(
			'if [ "${MERGE_OK:-0}" != "1" ]; then',
			`  echo "REFUSING: blocker not cleared (see header). Re-run with MERGE_OK=1 once resolved." >&2`,
			"  exit 1",
			"fi",
		);
	} else {
		L.push(
			'if [ "${MERGE_OK:-0}" != "1" ]; then',
			`  echo "REFUSING: re-run with MERGE_OK=1 after reading this script." >&2`,
			"  exit 1",
			"fi",
		);
	}
	L.push("");

	// --- record base tip ---
	L.push(
		"# --- step 1: refresh and verify the recorded base tip -------------------",
		"git fetch origin && git pull --ff-only",
		`BASE_TIP=${baseTip}`,
		'if ! git rev-parse --verify --quiet "$BASE_TIP" >/dev/null; then',
		'  echo "BASE_TIP=$BASE_TIP is not a known commit; are you in the OpenSSL clone?" >&2',
		"  exit 1",
		"fi",
		`if ! git merge-base --is-ancestor "$BASE_TIP" "origin/${base}"; then`,
		`  echo "BASE_TIP=$BASE_TIP is no longer an ancestor of origin/${base}: the branch moved." >&2`,
		'  echo "Re-derive the count by hand before backporting." >&2',
		"  exit 1",
		"fi",
		'echo "BASE_TIP=$BASE_TIP (ancestor of origin/' + base + ')"',
		"",
	);

	// --- merge ---
	L.push(
		"# --- step 2: merge to the base branch ------------------------------------",
		"# --nobuild: every target was already built and its suite run in the pre-flight;",
		"# re-running openssbuild here just repeats that work.",
		`# ${mode === "squash" ? "--squash: exactly 1 commit lands" : "plain ghmerge REBASES (counts are settled in step 3, not here)"}`,
		`ghmerge --noself --nobuild ${pr} ${reviewers.join(" ")} --target ${base}${mode === "squash" ? " --squash" : ""}`,
		"#",
		`# The landed count is NOT the PR's ${num} commits: a rebase autosquashes`,
		"# fixup!/squash! commits, and the maintainer may squash or amend at will.",
		`# Never predict it; read it off origin/${base} in the next step.`,
		"",
	);

	// --- the only authoritative count: AFTER the push ---
	// There is deliberately no pre-push count. After the rebase but before the push,
	// local <base> is a candidate, not the result: ghmerge's own rebase may already
	// have collapsed fixup! commits, and the maintainer can still autosquash, amend
	// or reorder. Asserting a number there aborts valid merges and proves nothing
	// about the remote. origin/<base> after the push is the only thing that is true.
	L.push(
		"# --- step 3: count what ACTUALLY landed (post-push) ---------------------",
		"# origin/<base> is the only authoritative result. fixup!/squash! commits have",
		"# already collapsed during the rebase; maintainer squashes/amends show up here too.",
		"git fetch origin",
		`NUM=$(git rev-list --count "$BASE_TIP..origin/${base}")`,
		`MERGED=$(git rev-parse "origin/${base}")`,
		'echo "MERGED=$MERGED"',
		'echo "landed on ' + base + ': $NUM commit(s) since $BASE_TIP"',
		`git log --oneline "$BASE_TIP..origin/${base}"`,
		'if [ "$NUM" -lt 1 ]; then',
		`  echo "REFUSING: no new commits on origin/${base}; the merge did not land." >&2`,
		"  exit 1",
		"fi",
		"",
	);

	// --- backports ---
	L.push("# --- step 4: backports ---------------------------------------------------");
	L.push(
		"# $NUM is read from origin/<base>, not predicted by the planner. pick-to-branch",
		'# prints "Number of commits to pick: $NUM" plus the commit list BEFORE acting.',
		"# Those must match the count above; if they disagree, abort rather than pick blind.",
	);
	if (!clean.length) L.push("# (no CLEAN backport targets)");
	for (const b of clean) {
		const t = PICK_TARGETS[b.branch];
		L.push("");
		L.push(`# backport to ${b.branch} (clean${b.tests ? `, suite ${b.tests}` : ""}) — $NUM commit(s)`);
		if (t) {
			L.push("git fetch origin && git pull --ff-only");
			L.push(`pick-to-branch "$MERGED" ${t} "$NUM"`);
		} else {
			L.push(`# pick-to-branch cannot target ${b.branch}; plain cherry-pick instead`);
			L.push("git fetch origin && git pull --ff-only");
			L.push(`git checkout --force ${b.branch} && git pull --ff-only`);
			L.push('if [ "$NUM" -eq 1 ]; then');
			L.push(`  git cherry-pick -e -x "$MERGED"`);
			L.push("else");
			L.push(`  git cherry-pick -e -x "$MERGED~$NUM..$MERGED"   # verify the count git prints`);
			L.push("fi");
		}
	}
	L.push("");

	L.push("# --- step 5: close the PR -----------------------------------------------");
	if (allGreen) {
		L.push(
			`gh pr close ${pr} --repo openssl/openssl --comment "Thank you. Merged ${landed.join(", ")}."`,
		);
		L.push("# --repo is required: from the openssl-merge checkout, gh cannot infer the repo.");
		L.push("# Never --delete-branch.");
	} else {
		L.push(
			`# NOT closing: ${blocked.map((b) => b.branch).join(", ")} did not land.`,
			"# Close by hand once every target is merged, listing only the landed branches.",
		);
	}
	L.push("");

	const script = L.join("\n");
	fs.writeFileSync(output, script, { mode: 0o755 });
	return { script, output, num, mode };
}

// ---------------------------------------------------------------------------
// registration
// ---------------------------------------------------------------------------

export default function opensslMergeTools(pi: ExtensionAPI) {
	registerPrApprovals(pi);

	pi.registerTool({
		name: "merge_triage",
		label: "Merge Triage",
		description:
			"Decide OpenSSL merge targets from the PR's `branch:` labels, settle BLOCKED-DEPENDENCY with " +
			"one git cat-file pass, and report refreshed remote tips plus each target's local tip and " +
			"whether git fetch left it not-fast-forwarded (behind/ahead/diverged), because the emitted " +
			"plan starts from local tips. LABELS ARE THE WHOLE SCOPE: pass `labels` and `base`, and the " +
			"tool returns TARGETS (work these only), STALE-LABEL (labelled but unmaintained, needing " +
			"manual PR correction), and NOT-TARGET (unlabelled, even if maintained). MAINTAINED is never " +
			"a scope signal. Read-only; no merge, no push.",
		promptSnippet: "Decide OpenSSL merge targets from branch labels, plus dependency blocks, fresh tips and local divergence",
		promptGuidelines: [
			"Always pass the PR's `branch:` labels in `labels` and its base.ref in `base`: labels are the " +
				"whole scope, so this is what makes a maintained-but-unlabelled branch come back NOT-TARGET.",
			"Use merge_triage before spawning any per-branch worker: only branches in the TARGETS line get " +
				"workers. STALE-LABEL means a manual PR label fix is needed; NOT-TARGET needs nothing.",
			"Call merge_triage with only MODIFIED patch paths in `paths`, and pass ADDED paths in `added_paths`: " +
				"an added file is absent from every target by definition and is never a dependency block.",
		],
		parameters: TriageParams,
		async execute(_id, params, signal) {
			const res = await triage(pi, params, signal);
			return {
				content: [
					{
						type: "text",
						text:
							`${res.table}\n\n` +
							`TARGETS (work these only): ${res.remaining.join(", ") || "-"}\n` +
							`BLOCKED-DEPENDENCY (no worker): ${res.blocked.join(", ") || "-"}\n` +
							`STALE-LABEL (report for MANUAL PR label correction, do not work): ${res.staleLabels.join(", ") || "-"}\n` +
							`NOT-TARGET (unlabelled or unmaintained; no worker, no command, no close mention): ${res.notTarget.join(", ") || "-"}\n\n` +
							verdictBlock(res.verdictRows),
					},
				],
				details: res,
			};
		},
	});

	pi.registerTool({
		name: "merge_teeth",
		label: "Merge Teeth Check",
		description:
			"Run the FULL test suite on a target branch: apply the PR's commits in order to a throwaway " +
			"worktree, build, run `make test`. PASS means the whole suite passes with the patch, so it " +
			"covers both the PR's new test and any neighbour the backport regressed. No reverted-hunk " +
			"control run, so a vacuous test cannot be detected. Never pushes, never resolves conflicts, " +
			"always cleans up.",
		promptSnippet: "Run the FULL test suite on a target branch (pass/fail, no control run)",
		promptGuidelines: [
			"Use merge_teeth on every pick-CLEAN OpenSSL target: it runs the FULL suite and returns PASS " +
				"when everything passes with the patch applied, FAIL when any recipe fails. It cannot tell " +
				"whether the new test has teeth.",
			"Do not pass `test_command` for the normal case: the default is the full suite and narrowing it " +
				"to one recipe (e.g. TESTS=\"test_sslapi\") hides regressions in neighbouring recipes.",
			"For a multi-commit PR, pass ALL its commits in merge_teeth's `commits` (oldest first), not just " +
				"head_sha: a later commit may rewrite lines an earlier one adds, so picking only the head fails.",
		],
		parameters: TeethParams,
		async execute(_id, params, signal) {
			const res = await teeth(pi, params, signal);
			return {
				content: [
					{
						type: "text",
						text:
							verdictBlock([
								{
									branch: params.branch,
									// FAIL is reported as TEST-FAILURES so teeth and cherry-check agree on
									// one word for "it ran and something failed". BUILD-FAILURES stays distinct:
									// the suite never ran, so it is not a test result.
									verdict: res.verdict === "FAIL" ? "TEST-FAILURES" : res.verdict,
									tests: res.verdict === "ERROR" ? `NOT-RUN ${res.detail}` : res.verdict,
									notes: `${res.detail}; post-fix exit ${res.postFix}; ccache ${res.ccacheAfter || "-"}`,
								},
							]) +
							`\n\nlog:\n${res.log}`,
					},
				],
				details: res,
			};
		},
	});

	pi.registerTool({
		name: "merge_plan",
		label: "Merge Plan",
		description:
			"Emit the ready-to-run bash plan for an OpenSSL PR merge into /tmp, with the backport " +
			"commit count derived from the merge mode (squash=1, plain ghmerge=PR commit count) " +
			"instead of guessed. The emitted script re-derives the count at runtime and refuses " +
			"to backport when it disagrees. Writes a script only: never merges, pushes, or closes.",
		promptSnippet: "Write a ready-to-run merge/backport plan to /tmp with a verified commit count",
		promptGuidelines: [
			"Use merge_plan after triage and cherry-check, once every target has a verdict. Pass the " +
				"base branch's remote tip recorded BEFORE the merge as base_tip: it is the left-hand " +
				"side of every commit count and cannot be recovered afterwards.",
			"Pass all PR commits oldest-first to merge_plan; <num> is derived from their length and the " +
				"merge mode, so a plain ghmerge (rebase) and --squash never disagree in the script.",
			"merge_plan never resolves conflicts: CONFLICT and BLOCKED-DEPENDENCY targets get comments " +
				"only, and the PR-close line is omitted unless every target landed.",
		],
		parameters: PlanParams,
		async execute(_id, params) {
			const res = emitPlan(params);
			return {
				content: [
					{
						type: "text",
						text:
							"wrote " + res.output + " (mode " + res.mode + ", <num>=" + res.num + ")\n\n" +
							verdictBlock(planVerdictRows(params)) +
							`\n\n` +
							"```bash\n" + res.script + "```",
					},
				],
				details: { output: res.output, num: res.num, mode: res.mode },
			};
		},
	});
}
