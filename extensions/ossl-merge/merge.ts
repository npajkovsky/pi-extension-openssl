/**
 * "Ready to merge" rules for openssl/openssl.
 *
 * The authority is CONTRIBUTING.md, "The review process":
 *
 *   1. the label 'approval: review pending' is added
 *   2. once two or more approvals from Committers arrive, it becomes 'approval: done'
 *   3. 24 hours later it becomes 'approval: ready to merge', provided the PR has
 *      not been updated in the meantime (any push, comment or label change defers
 *      the transition, which is then done manually by a committer)
 *   4. some time after this it is merged and closed
 *
 * Two consequences shape this module:
 *
 * GitHub's own merge fields are NOT usable here. The repo has no branch protection
 * and no rulesets, so `mergeStateStatus` does not encode the approval process: every
 * sampled `approval: ready to merge` PR reported BLOCKED with a MERGEABLE head. The
 * label is the signal, the merge state is noise.
 *
 * "Ready to merge" is therefore computed from labels, approvals and holds, and every
 * verdict carries its reasons. A PR is reported ready only when nothing blocks it;
 * anything ambiguous is reported as blocked with the specific reason, never guessed
 * into the ready set.
 */

import type { RawPr } from "./types.ts";
import { BOTS, isEligibleReviewer, standingReviews, type ReviewerPolicy } from "./analysis.ts";

/** The label a committer adds once the process reaches its final stage. */
export const READY_LABEL = "approval: ready to merge";
/** The label that starts the process. */
export const PENDING_LABEL = "approval: review pending";
/** The intermediate label: two or more committer approvals, cooling off. */
export const DONE_LABEL = "approval: done";
/** Every `hold:` label blocks a merge, whatever its suffix. */
export const HOLD_PREFIX = "hold:";

/** CONTRIBUTING.md: two or more approvals from Committers. */
export const REQUIRED_APPROVALS = 2;
/** CONTRIBUTING.md: the ready label appears 24 hours after the approvals. */
export const COOLDOWN_MS = 24 * 60 * 60 * 1000;

export type MergeVerdict = "ready" | "blocked";

export interface MergeAssessment {
	number: number;
	title: string;
	url: string;
	base: string;
	author: string | null;
	updatedAt: string;
	verdict: MergeVerdict;
	/** Human-readable blockers. Empty exactly when verdict is "ready". */
	blockers: string[];
	/** Approving committer logins, newest decision first-wins, sorted. */
	approvers: string[];
	/** `hold:` labels present. */
	holds: string[];
	/** The approval-process label this PR currently carries, if any. */
	stage: string | null;
	/** Timestamp of the approval that completes the required count, if reached. */
	secondApprovalAt: string | null;
	/** Hours since the last update, which is what defers the cooldown. */
	hoursSinceUpdate: number | null;
	/** Committer reviewers who requested changes and have not since approved. */
	changesRequested: string[];
	/** Reviewer logins whose latest decision is COMMENTED but who have no approval. */
	commentedOnly: string[];
	/** True when the review history was capped, so approvals may be undercounted. */
	historyTruncated: boolean;
}

function time(value: string | null | undefined): string {
	const ms = value ? Date.parse(value) : Number.NaN;
	return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
}

function labelsOf(pr: RawPr): string[] {
	return (pr.labels?.nodes ?? []).map((label) => label.name).filter(Boolean);
}

/**
 * Approving committers, newest decision wins per reviewer (the same standing-decision
 * rule the rest of the extension uses). Returns logins plus the approvals sorted by
 * time so "the approval that completed the count" is well defined.
 */
export function approvingCommitters(
	pr: RawPr,
	policy: ReviewerPolicy,
): { logins: string[]; approvals: { login: string; at: string }[]; changesRequested: string[]; commentedOnly: string[] } {
	const standing = standingReviews(pr.reviews?.nodes ?? []);
	const approvals: { login: string; at: string }[] = [];
	const changesRequested: string[] = [];
	const commentedOnly: string[] = [];
	for (const review of standing.values()) {
		if (review.state === "DISMISSED") continue;
		const eligible = isEligibleReviewer(review.login, policy);
		if (review.state === "APPROVED") {
			// Approvals only count from committers: CONTRIBUTING.md says "two or more
			// approvals from Committers", and a non-committer approval is not one.
			if (eligible) approvals.push({ login: review.login, at: review.at });
		} else if (review.state === "CHANGES_REQUESTED") {
			// A standing change request blocks regardless of committer status: a
			// reviewer asking for changes is not satisfied, and silently ignoring a
			// non-committer's objection would misreport the PR as ready.
			changesRequested.push(review.login);
		} else if (eligible) {
			commentedOnly.push(review.login);
		}
	}
	approvals.sort((a, b) => a.at.localeCompare(b.at) || a.login.localeCompare(b.login));
	return {
		logins: approvals.map((approval) => approval.login).sort(),
		approvals,
		changesRequested: changesRequested.sort(),
		commentedOnly: commentedOnly.sort(),
	};
}

/**
 * Assess one PR. `now` is injected so the cooldown is testable.
 *
 * The ready set is deliberately conservative: the label must be present, no `hold:`
 * label may be, no standing change request may exist, and the PR must not be a draft.
 * The cooldown is computed but reported as a warning rather than a blocker, because
 * CONTRIBUTING.md says the label is applied manually by a committer -- by the time the
 * label exists, a human has already made the call. Reporting the elapsed time keeps
 * that decision auditable without second-guessing it.
 */
export function assessMerge(pr: RawPr, policy: ReviewerPolicy, now = Date.now()): MergeAssessment {
	const labels = labelsOf(pr);
	const holds = labels.filter((label) => label.startsWith(HOLD_PREFIX)).sort();
	const stage = labels.includes(READY_LABEL)
		? READY_LABEL
		: labels.includes(DONE_LABEL)
			? DONE_LABEL
			: labels.includes(PENDING_LABEL)
				? PENDING_LABEL
				: null;
	const { logins, approvals, changesRequested, commentedOnly } = approvingCommitters(pr, policy);
	const updated = time(pr.updatedAt);
	const hoursSinceUpdate = updated ? Math.round(((now - Date.parse(updated)) / 3_600_000) * 10) / 10 : null;
	const secondApprovalAt = approvals.length >= REQUIRED_APPROVALS ? approvals[REQUIRED_APPROVALS - 1].at : null;

	const blockers: string[] = [];
	if (pr.isDraft) blockers.push("draft");
	if (!labels.includes(READY_LABEL)) {
		blockers.push(
			stage ? `stage is ${stage}` : "no approval label",
		);
	}
	if (holds.length) blockers.push(`held: ${holds.join(", ")}`);
	if (changesRequested.length) blockers.push(`changes requested by ${changesRequested.join(", ")}`);

	// A merge conflict is a real blocker, and `mergeable` is independent of the
	// repo's approval process even though `mergeStateStatus` is not.
	if (pr.mergeable === "CONFLICTING") blockers.push("merge conflict");

	// Two or more committer approvals are the stated precondition. If the ready label
	// is present but the count is short, the history may simply be capped: say so
	// rather than assuming the label is wrong.
	if (logins.length < REQUIRED_APPROVALS) {
		const reviewsTruncated = (pr.reviews?.totalCount ?? 0) > (pr.reviews?.nodes?.length ?? 0);
		blockers.push(
			`${logins.length} committer approval(s), ${REQUIRED_APPROVALS} required` +
				(reviewsTruncated ? " (review history capped, count may be short)" : ""),
		);
	}

	return {
		number: pr.number,
		title: pr.title,
		url: pr.url,
		base: pr.baseRefName,
		author: pr.author?.login ?? null,
		updatedAt: updated || pr.updatedAt,
		verdict: blockers.length ? "blocked" : "ready",
		blockers,
		approvers: logins,
		holds,
		stage,
		secondApprovalAt,
		hoursSinceUpdate,
		changesRequested,
		commentedOnly,
		historyTruncated: (pr.reviews?.totalCount ?? 0) > (pr.reviews?.nodes?.length ?? 0),
	};
}

export interface MergeFilter {
	/** Include draft PRs. Off by default: a draft is never ready. */
	drafts?: boolean;
	/** Only PRs based on this branch. */
	branch?: string;
	/** Only one verdict. */
	verdict?: MergeVerdict;
	approver?: string;
}

export interface MergeAnalysis {
	totalPrs: number;
	scopedPrs: number;
	ready: number;
	blocked: number;
	results: MergeAssessment[];
	fetchedAt: string;
	committerCount: number;
	committersFetchedAt: string;
}

/**
 * Assess every open PR and keep the ready ones plus, optionally, the blocked ones.
 *
 * Unlike /ossl-gh-single-approval, this does not filter to a candidate class first: the
 * ready label is the entry point, and a PR without it is simply blocked at its stage.
 * Ordering is oldest-ready first, so the longest-waiting mergeable work surfaces.
 */
export function analyseMerge(
	prs: readonly RawPr[],
	policy: ReviewerPolicy,
	filter: MergeFilter = {},
	now = Date.now(),
): MergeAnalysis {
	const assessments: MergeAssessment[] = [];
	let scopedPrs = 0;
	for (const pr of prs) {
		if (filter.branch && pr.baseRefName !== filter.branch) continue;
		if (pr.isDraft && !filter.drafts) continue;
		scopedPrs++;
		const assessment = assessMerge(pr, policy, now);
		if (filter.verdict && assessment.verdict !== filter.verdict) continue;
		if (filter.approver && !assessment.approvers.includes(filter.approver)) continue;
		assessments.push(assessment);
	}
	// Ready PRs oldest-updated first (longest waiting); blocked ones newest first,
	// because a freshly blocked PR is the one most likely to need attention.
	assessments.sort((a, b) => {
		if (a.verdict !== b.verdict) return a.verdict === "ready" ? -1 : 1;
		return a.verdict === "ready"
			? a.updatedAt.localeCompare(b.updatedAt) || a.number - b.number
			: a.number - b.number;
	});
	return {
		totalPrs: prs.length,
		scopedPrs,
		ready: assessments.filter((row) => row.verdict === "ready").length,
		blocked: assessments.filter((row) => row.verdict === "blocked").length,
		results: assessments,
		fetchedAt: new Date(now).toISOString(),
		committerCount: policy.committers.size,
		committersFetchedAt: policy.fetchedAt ?? "",
	};
}

/** A cell must stay on one line and must not contain a pipe, or the GFM row breaks. */
function cell(value: string, width = 90): string {
	const clipped = value.length <= width ? value : value.slice(0, width - 1) + "…";
	return clipped.replace(/\n/g, " ").replace(/\|/g, "\\|");
}

function shortDate(value: string): string {
	return value ? value.slice(0, 10) : "-";
}

/**
 * GFM table. `#N` tags stay bare for the same reason as in analysis.ts: Pi appends
 * ` (url)` to a Markdown link whose text differs from its target when OSC 8 is
 * unavailable, which would break column alignment. Links live in the summary notes.
 */
function readyTable(rows: MergeAssessment[]): string {
	const lines = ["| # | approvers | base | updated | title |", "|---|---|---|---|---|"];
	for (const row of rows) {
		const waiting = row.hoursSinceUpdate === null ? "" : ` (${row.hoursSinceUpdate}h since update)`;
		lines.push(
			`| ${cell(`#${row.number}`)} | ${cell(row.approvers.join(", "))} | ${cell(row.base)} | ${cell(shortDate(row.updatedAt))} | ${cell(row.title + waiting)} |`,
		);
	}
	if (!rows.length) lines.push("| _(none)_ | | | | |");
	return lines.join("\n");
}

/**
 * Blocked PRs worth listing: past the approval gate, or carrying the ready label that
 * something else contradicts. A PR with no approvals and no label is simply not started,
 * and listing hundreds of those buries the maintainer's actual question.
 */
export function notableBlocked(analysis: MergeAnalysis): MergeAssessment[] {
	return analysis.results.filter(
		(row) =>
			row.verdict === "blocked" &&
			(row.stage === READY_LABEL || row.stage === DONE_LABEL || row.approvers.length >= REQUIRED_APPROVALS),
	);
}

function blockedTable(rows: MergeAssessment[]): string {
	const lines = ["| # | stage | approvers | blockers | base | title |", "|---|---|---|---|---|---|"];
	for (const row of rows) {
		lines.push(
			`| ${cell(`#${row.number}`)} | ${cell(row.stage ?? "-")} | ${cell(row.approvers.length ? row.approvers.join(", ") : "-")} | ` +
				`${cell(row.blockers.join("; "))} | ${cell(row.base)} | ${cell(row.title)} |`,
		);
	}
	if (!rows.length) lines.push("| _(none)_ | | | | | |");
	return lines.join("\n");
}

export interface MergeReportOptions {
	/** Include the blocked table. Off by default: the ready set is the answer. */
	showBlocked?: boolean;
	/** Viewer login, for the "have I commented" note. */
	viewer?: string;
}

/**
 * The report. Ready PRs lead; the blocked table is opt-in because on a repo this busy
 * most open PRs are blocked on something and listing them all buries the answer.
 */
export function mergeReport(analysis: MergeAnalysis, options: MergeReportOptions = {}): string {
	const ready = analysis.results.filter((row) => row.verdict === "ready");
	const blocked = analysis.results.filter((row) => row.verdict === "blocked");
	const lines = [
		`openssl/openssl: ${analysis.ready} PR(s) ready to merge`,
		`scanned ${analysis.totalPrs} open PRs; ${analysis.scopedPrs} in scope (drafts excluded), ` +
			`committer roster ${analysis.committerCount} members` +
			(analysis.committersFetchedAt ? ` (fetched ${analysis.committersFetchedAt})` : ""),
		`ready = '${READY_LABEL}' label, no '${HOLD_PREFIX}' label, no standing change request, ` +
			`>= ${REQUIRED_APPROVALS} committer approvals`,
		"",
		`== ready to merge (${ready.length}) ==`,
		readyTable(ready),
		"",
	];
	if (options.showBlocked) {
		const notable = notableBlocked(analysis);
		lines.push(`== blocked, past the approval gate (${notable.length}) ==`, blockedTable(notable), "");
		const omitted = blocked.length - notable.length;
		if (omitted > 0) {
			lines.push(
				`${omitted} further PR(s) are blocked without reaching the approval gate (no label, fewer than ` +
					`${REQUIRED_APPROVALS} approvals); use --json for the complete set.`,
			);
			lines.push("");
		}
	}
	if (!analysis.results.length) lines.push("(no PRs in scope)", "");
	// The stale-label warning is worth printing even without --blocked: a PR that
	// carries the ready label but is held is the one case where the label and the
	// facts disagree, and it is exactly what a maintainer must not merge blindly.
	const labelledButHeld = analysis.results.filter((row) => row.verdict === "blocked" && row.stage === READY_LABEL);
	if (labelledButHeld.length) {
		lines.push(
			`! Carries '${READY_LABEL}' but is still blocked (stale label?): ` +
				labelledButHeld.map((row) => `#${row.number} (${row.blockers.join("; ")})`).join(", "),
		);
	}
	return lines.join("\n");
}
