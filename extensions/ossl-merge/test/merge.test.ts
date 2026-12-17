import assert from "node:assert/strict";
import test from "node:test";
import type { RawPr, RawReview } from "../types.ts";
import type { ReviewerPolicy } from "../analysis.ts";
import {
	COOLDOWN_MS,
	DONE_LABEL,
	HOLD_PREFIX,
	PENDING_LABEL,
	READY_LABEL,
	REQUIRED_APPROVALS,
	analyseMerge,
	approvingCommitters,
	assessMerge,
	mergeReport,
	notableBlocked,
} from "../merge.ts";

function policyOf(...logins: string[]): ReviewerPolicy {
	return { committers: new Set(logins.map((login) => login.toLowerCase())) };
}
const ESTR = policyOf("esyr", "t8m", "nhorman", "andrewkdinh", "bob-beck", "paulidale");

function review(login: string, state: string, submittedAt: string, commit = "head"): RawReview {
	return { author: { login }, authorAssociation: "MEMBER", state, submittedAt, commit: { oid: commit } };
}

function pr(overrides: Partial<RawPr> = {}): RawPr {
	return {
		id: "PR_1",
		number: 1,
		title: "fixture",
		url: "https://github.com/openssl/openssl/pull/1",
		isDraft: false,
		baseRefName: "master",
		reviewDecision: null,
		updatedAt: "2026-01-04T00:00:00Z",
		headRefOid: "head",
		mergeable: "MERGEABLE",
		author: { login: "author" },
		labels: { totalCount: 0, nodes: [] },
		commits: { nodes: [{ commit: { oid: "head" } }] },
		reviews: { totalCount: 0, nodes: [] },
		reviewRequests: { totalCount: 0, nodes: [] },
		comments: { totalCount: 0, nodes: [] },
		reviewThreads: { totalCount: 0, nodes: [] },
		...overrides,
	};
}

function labels(...names: string[]) {
	return { totalCount: names.length, nodes: names.map((name) => ({ name })) };
}

function readyPr(overrides: Partial<RawPr> = {}): RawPr {
	return pr({
		number: 100,
		labels: labels(READY_LABEL),
		reviews: {
			totalCount: 2,
			nodes: [review("esyr", "APPROVED", "2026-01-01T00:00:00Z"), review("t8m", "APPROVED", "2026-01-02T00:00:00Z")],
		},
		...overrides,
	});
}

const NOW = Date.parse("2026-01-05T00:00:00Z");

// --- the ready verdict ----------------------------------------------------

test("a labelled PR with two committer approvals and no holds is ready", () => {
	const assessment = assessMerge(readyPr(), ESTR, NOW);
	assert.equal(assessment.verdict, "ready");
	assert.deepEqual(assessment.blockers, []);
	assert.deepEqual(assessment.approvers, ["esyr", "t8m"]);
});

test("the label alone is not enough to be ready", () => {
	// One approval, labelled ready: the stated precondition is two or more.
	const assessment = assessMerge(readyPr({ reviews: { totalCount: 1, nodes: [review("esyr", "APPROVED", "2026-01-01T00:00:00Z")] } }), ESTR, NOW);
	assert.equal(assessment.verdict, "blocked");
	assert.match(assessment.blockers.join("; "), /1 committer approval\(s\), 2 required/);
});

test("two approvals without the label are not ready", () => {
	const assessment = assessMerge(readyPr({ labels: labels(DONE_LABEL) }), ESTR, NOW);
	assert.equal(assessment.verdict, "blocked");
	assert.match(assessment.blockers.join("; "), /stage is approval: done/);
});

test("any hold label blocks readiness", () => {
	for (const hold of ["hold: discussion", "hold: need rebase", "hold: AI generated", "hold: wait for master"]) {
		const assessment = assessMerge(readyPr({ labels: labels(READY_LABEL, hold) }), ESTR, NOW);
		assert.equal(assessment.verdict, "blocked", hold);
		assert.match(assessment.blockers.join("; "), /held:/);
		assert.ok(assessment.holds.includes(hold));
	}
});

test("a standing change request blocks readiness and is named", () => {
	const assessment = assessMerge(
		readyPr({
			reviews: {
				totalCount: 3,
				nodes: [
					review("esyr", "APPROVED", "2026-01-01T00:00:00Z"),
					review("t8m", "APPROVED", "2026-01-02T00:00:00Z"),
					review("nhorman", "CHANGES_REQUESTED", "2026-01-03T00:00:00Z"),
				],
			},
		}),
		ESTR,
		NOW,
	);
	assert.equal(assessment.verdict, "blocked");
	assert.deepEqual(assessment.changesRequested, ["nhorman"]);
	assert.match(assessment.blockers.join("; "), /changes requested by nhorman/);
});

test("a later approval supersedes an earlier change request", () => {
	const assessment = assessMerge(
		readyPr({
			reviews: {
				totalCount: 3,
				nodes: [
					review("esyr", "APPROVED", "2026-01-01T00:00:00Z"),
					review("nhorman", "CHANGES_REQUESTED", "2026-01-02T00:00:00Z"),
					review("nhorman", "APPROVED", "2026-01-03T00:00:00Z"),
				],
			},
		}),
		ESTR,
		NOW,
	);
	assert.equal(assessment.verdict, "ready");
	assert.deepEqual(assessment.changesRequested, []);
	assert.deepEqual(assessment.approvers, ["esyr", "nhorman"]);
});

test("a dismissed approval does not count", () => {
	const assessment = assessMerge(
		readyPr({
			reviews: {
				totalCount: 3,
				nodes: [
					review("esyr", "APPROVED", "2026-01-01T00:00:00Z"),
					review("t8m", "APPROVED", "2026-01-02T00:00:00Z"),
					review("t8m", "DISMISSED", "2026-01-03T00:00:00Z"),
				],
			},
		}),
		ESTR,
		NOW,
	);
	assert.equal(assessment.verdict, "blocked");
});

test("drafts are never ready", () => {
	const assessment = assessMerge(readyPr({ isDraft: true }), ESTR, NOW);
	assert.equal(assessment.verdict, "blocked");
	assert.match(assessment.blockers.join("; "), /draft/);
});

test("a merge conflict blocks readiness", () => {
	const assessment = assessMerge(readyPr({ mergeable: "CONFLICTING" }), ESTR, NOW);
	assert.equal(assessment.verdict, "blocked");
	assert.match(assessment.blockers.join("; "), /merge conflict/);
});

test("GitHub mergeStateStatus is deliberately not consulted", () => {
	// Every sampled ready-label PR reports BLOCKED because the repo has no branch
	// protection; treating that as a blocker would make the tool useless.
	for (const state of ["BLOCKED", "BEHIND", "UNKNOWN", "DIRTY", undefined]) {
		const assessment = assessMerge(readyPr({ mergeStateStatus: state }), ESTR, NOW);
		assert.equal(assessment.verdict, "ready", `mergeStateStatus=${state}`);
	}
});

// --- approval counting ----------------------------------------------------

test("non-committer approvals do not count toward the required two", () => {
	const assessment = assessMerge(
		readyPr({
			reviews: {
				totalCount: 2,
				nodes: [review("esyr", "APPROVED", "2026-01-01T00:00:00Z"), review("outsider", "APPROVED", "2026-01-02T00:00:00Z")],
			},
		}),
		ESTR,
		NOW,
	);
	assert.deepEqual(assessment.approvers, ["esyr"]);
	assert.equal(assessment.verdict, "blocked");
});

test("a non-committer change request still blocks", () => {
	const assessment = assessMerge(
		readyPr({
			reviews: {
				totalCount: 3,
				nodes: [
					review("esyr", "APPROVED", "2026-01-01T00:00:00Z"),
					review("t8m", "APPROVED", "2026-01-02T00:00:00Z"),
					review("outsider", "CHANGES_REQUESTED", "2026-01-03T00:00:00Z"),
				],
			},
		}),
		ESTR,
		NOW,
	);
	assert.equal(assessment.verdict, "blocked");
	assert.deepEqual(assessment.changesRequested, ["outsider"]);
});

test("a capped review history is called out rather than trusted", () => {
	const assessment = assessMerge(
		readyPr({ reviews: { totalCount: 60, nodes: [review("esyr", "APPROVED", "2026-01-01T00:00:00Z")] } }),
		ESTR,
		NOW,
	);
	assert.equal(assessment.historyTruncated, true);
	assert.match(assessment.blockers.join("; "), /review history capped/);
});

test("the second approval timestamp is the one that completes the count", () => {
	const { approvals } = approvingCommitters(
		readyPr({
			reviews: {
				totalCount: 3,
				nodes: [
					review("esyr", "APPROVED", "2026-01-01T00:00:00Z"),
					review("paulidale", "APPROVED", "2026-01-03T00:00:00Z"),
					review("t8m", "APPROVED", "2026-01-02T00:00:00Z"),
				],
			},
		}),
		ESTR,
	);
	// approvals are time-sorted, so the second is the one that reached the count
	assert.deepEqual(
		approvals.map((a) => a.login),
		["esyr", "t8m", "paulidale"],
	);
	const assessment = assessMerge(readyPr({
		reviews: {
			totalCount: 3,
			nodes: [
				review("esyr", "APPROVED", "2026-01-01T00:00:00Z"),
				review("paulidale", "APPROVED", "2026-01-03T00:00:00Z"),
				review("t8m", "APPROVED", "2026-01-02T00:00:00Z"),
			],
		},
	}), ESTR, NOW);
	// t8m approved second chronologically, so that is the approval reaching the count.
	assert.equal(assessment.secondApprovalAt, "2026-01-02T00:00:00Z");
});

test("hours since update are reported so the 24h cooldown is auditable", () => {
	const assessment = assessMerge(readyPr({ updatedAt: "2026-01-04T00:00:00Z" }), ESTR, NOW);
	assert.equal(assessment.hoursSinceUpdate, 24);
});

// --- analysis and filters -------------------------------------------------

test("analyseMerge keeps only ready PRs by default and counts both verdicts", () => {
	const ready = readyPr({ number: 100 });
	const blocked = readyPr({ number: 101, labels: labels(DONE_LABEL) });
	const analysis = analyseMerge([ready, blocked], ESTR, { verdict: "ready" }, NOW);
	assert.equal(analysis.ready, 1);
	assert.equal(analysis.blocked, 0);
	assert.equal(analysis.results[0].number, 100);
	assert.equal(analysis.scopedPrs, 2);
});

test("drafts are excluded from scope unless asked for", () => {
	const draft = readyPr({ number: 102, isDraft: true });
	assert.equal(analyseMerge([draft], ESTR, {}, NOW).scopedPrs, 0);
	assert.equal(analyseMerge([draft], ESTR, { drafts: true }, NOW).scopedPrs, 1);
	// even in scope, a draft is not ready
	assert.equal(analyseMerge([draft], ESTR, { drafts: true, verdict: "ready" }, NOW).ready, 0);
});

test("branch and approver filters apply", () => {
	const master = readyPr({ number: 100 });
	const branchPr = readyPr({ number: 101, baseRefName: "openssl-3.5" });
	assert.deepEqual(
		analyseMerge([master, branchPr], ESTR, { branch: "openssl-3.5" }, NOW).results.map((r) => r.number),
		[101],
	);
	assert.deepEqual(
		analyseMerge([master, branchPr], ESTR, { approver: "t8m" }, NOW).results.map((r) => r.number),
		[100, 101],
	);
	assert.deepEqual(
		analyseMerge([master], ESTR, { approver: "nobody" }, NOW).results.map((r) => r.number),
		[],
	);
});

test("ready PRs sort oldest-updated first so the longest-waiting surface", () => {
	const older = readyPr({ number: 100, updatedAt: "2026-01-01T00:00:00Z" });
	const newer = readyPr({ number: 101, updatedAt: "2026-01-03T00:00:00Z" });
	const analysis = analyseMerge([newer, older], ESTR, { verdict: "ready" }, NOW);
	assert.deepEqual(
		analysis.results.map((r) => r.number),
		[100, 101],
	);
});

// --- report ---------------------------------------------------------------

test("the report leads with the ready count and omits blocked unless asked", () => {
	const analysis = analyseMerge([readyPr({ number: 100 }), readyPr({ number: 101, labels: labels(DONE_LABEL) })], ESTR, {}, NOW);
	const text = mergeReport(analysis);
	assert.match(text, /1 PR\(s\) ready to merge/);
	assert.match(text, /== ready to merge \(1\) ==/);
	assert.doesNotMatch(text, /== blocked/);
});

test("--blocked lists blocked PRs past the approval gate with per-row reasons", () => {
	const analysis = analyseMerge([readyPr({ number: 100 }), readyPr({ number: 101, labels: labels(DONE_LABEL) })], ESTR, {}, NOW);
	const text = mergeReport(analysis, { showBlocked: true });
	assert.match(text, /== blocked, past the approval gate \(1\) ==/);
	assert.match(text, /stage is approval: done/);
});

test("--blocked omits PRs that never reached the approval gate", () => {
	// A PR with no approvals and no label is not started, not "blocked on something".
	const notStarted = pr({ number: 200, labels: labels(), reviews: { totalCount: 0, nodes: [] } });
	const analysis = analyseMerge([readyPr({ number: 101, labels: labels(DONE_LABEL) }), notStarted], ESTR, {}, NOW);
	const text = mergeReport(analysis, { showBlocked: true });
	assert.doesNotMatch(text, /#200/);
	assert.match(text, /1 further PR\(s\) are blocked without reaching the approval gate/);
	assert.deepEqual(
		notableBlocked(analysis).map((r) => r.number),
		[101],
	);
});

test("a stale-label warning appears even without --blocked", () => {
	const held = readyPr({ number: 105, labels: labels(READY_LABEL, "hold: need rebase") });
	const text = mergeReport(analyseMerge([held], ESTR, {}, NOW));
	assert.match(text, /stale label\?/);
	assert.match(text, /#105/);
});

test("an empty scope says so instead of printing empty tables", () => {
	const text = mergeReport(analyseMerge([], ESTR, {}, NOW));
	assert.match(text, /0 PR\(s\) ready to merge/);
	assert.match(text, /\(no PRs in scope\)/);
});
