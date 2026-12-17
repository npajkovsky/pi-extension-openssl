/** Pure analysis and rendering. Deliberately independent of pi, gh and the network. */

import type {
	Analysis,
	Cache,
	PrResult,
	RawPr,
	RawReview,
	SortMode,
	StandingReview,
	ViewOptions,
} from "./types.ts";

export const BOTS = new Set(["openssl-machine", "github-actions[bot]"]);

/**
 * A reviewer counts only if the OSSLP `commit` group says they are a committer.
 * GitHub's authorAssociation is NOT consulted: it reports 160 distinct reviewers
 * as MEMBER while the commit group has 31 active members, so MEMBER is far too
 * permissive (#30592 and #34296 look like single approvals under it, but their
 * sole approver is not a committer).
 *
 * The roster is required, never defaulted: without it, analysis would silently
 * fall back to the wrong rule and over-count approvals.
 */
export interface ReviewerPolicy {
	committers: Set<string>;
	/** When the OSSLP commit-group roster was fetched. */
	fetchedAt?: string;
}

export function requirePolicy(policy: ReviewerPolicy | undefined): ReviewerPolicy {
	if (!policy || !(policy.committers instanceof Set)) {
		throw new Error("committer roster required: analyse() needs the OSSLP commit group, not authorAssociation");
	}
	return policy;
}

export function isEligibleReviewer(login: string, policy: ReviewerPolicy): boolean {
	if (!login || BOTS.has(login) || login.endsWith("[bot]")) return false;
	return policy.committers.has(login.toLowerCase());
}

function time(value: string | null | undefined): string {
	return value ?? "";
}

function maxTime(values: string[]): string {
	return values.reduce((max, value) => (value > max ? value : max), "");
}

/**
 * Standing review decisions, one per reviewer.
 *
 * COMMENTED and PENDING are activity, not decisions: they must not erase an
 * earlier APPROVED or CHANGES_REQUESTED. DISMISSED does erase an approval.
 * The review log is sorted explicitly because correctness must not depend on
 * GitHub's connection ordering.
 */
export function standingReviews(reviews: RawReview[]): Map<string, StandingReview> {
	const ordered = [...reviews]
		.filter((review) => review.author?.login)
		.sort((a, b) => time(a.submittedAt).localeCompare(time(b.submittedAt)));
	const latest = new Map<string, StandingReview>();
	for (const review of ordered) {
		if (review.state !== "APPROVED" && review.state !== "CHANGES_REQUESTED" && review.state !== "DISMISSED") {
			continue;
		}
		const login = review.author!.login;
		latest.set(login, {
			login,
			state: review.state,
			at: time(review.submittedAt),
			commit: review.commit?.oid ?? "",
			association: review.authorAssociation ?? "",
		});
	}
	return latest;
}

export interface ApprovalState {
	approvals: StandingReview[];
	changes: StandingReview[];
	dismissed: StandingReview[];
	externalApprovals: StandingReview[];
}

export function approvalState(pr: RawPr, policy: ReviewerPolicy): ApprovalState {
	const approvals: StandingReview[] = [];
	const changes: StandingReview[] = [];
	const dismissed: StandingReview[] = [];
	const externalApprovals: StandingReview[] = [];
	for (const review of standingReviews(pr.reviews?.nodes ?? []).values()) {
		const eligible = isEligibleReviewer(review.login, policy);
		if (review.state === "APPROVED") {
			if (eligible) approvals.push(review);
			else externalApprovals.push(review);
		} else if (review.state === "CHANGES_REQUESTED" && eligible) {
			changes.push(review);
		} else if (review.state === "DISMISSED") {
			dismissed.push(review);
		}
	}
	return { approvals, changes, dismissed, externalApprovals };
}

/** Used by the cache fetcher to decide which PRs need comments/review threads. */
export function isSingleApprovalCandidate(pr: RawPr, policy: ReviewerPolicy): boolean {
	const state = approvalState(pr, policy);
	return state.approvals.length === 1 && state.changes.length === 0;
}

interface ActivityMark {
	login: string;
	at: string;
}

function collaborationActivity(
	pr: RawPr,
	policy: ReviewerPolicy,
	viewer?: string,
): {
	committer: ActivityMark[];
	author: ActivityMark[];
	/** Marks authored by `viewer`, so "did I already comment?" is answerable. */
	viewer: ActivityMark[];
	unresolvedThreads: number;
} {
	const authorLogin = pr.author?.login;
	const committer: ActivityMark[] = [];
	const author: ActivityMark[] = [];
	const mine: ActivityMark[] = [];
	const add = (mark: ActivityMark, association: string | null, reviewActivity = false) => {
		if (!mark.login || !mark.at || BOTS.has(mark.login) || mark.login.endsWith("[bot]")) return;
		// Recorded independently of the committer rule: the viewer may or may not be a
		// committer, and "have I commented" must not depend on that.
		if (viewer && mark.login.toLowerCase() === viewer.toLowerCase()) mine.push(mark);
		if (mark.login === authorLogin) {
			author.push(mark);
		} else if (isEligibleReviewer(mark.login, policy)) {
			committer.push(mark);
		}
	};

	for (const comment of pr.comments?.nodes ?? []) {
		add(
			{ login: comment.author?.login ?? "", at: time(comment.createdAt) },
			comment.authorAssociation,
		);
	}
	for (const review of pr.reviews?.nodes ?? []) {
		const login = review.author?.login ?? "";
		if (login === authorLogin) {
			add({ login, at: time(review.submittedAt) }, review.authorAssociation);
		} else if (review.state === "COMMENTED") {
			add({ login, at: time(review.submittedAt) }, review.authorAssociation, true);
		}
	}
	let unresolvedThreads = 0;
	for (const thread of pr.reviewThreads?.nodes ?? []) {
		if (!thread.isResolved && !thread.isOutdated) unresolvedThreads++;
		for (const comment of thread.comments?.nodes ?? []) {
			add(
				{ login: comment.author?.login ?? "", at: time(comment.createdAt) },
				comment.authorAssociation,
			);
		}
	}
	return { committer, author, viewer: mine, unresolvedThreads };
}

function connectionCapped(connection: { totalCount?: number; nodes: unknown[] } | undefined): boolean {
	return Boolean(connection && (connection.totalCount ?? 0) > connection.nodes.length);
}

function compareResults(sort: SortMode): (a: PrResult, b: PrResult) => number {
	switch (sort) {
		case "newest":
			return (a, b) => b.number - a.number;
		case "updated":
			return (a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number;
		case "approver":
			return (a, b) => a.approver.localeCompare(b.approver) || a.number - b.number;
		case "oldest":
		default:
			return (a, b) => a.number - b.number;
	}
}

export function analyse(
	cache: Cache,
	options: ViewOptions = {},
	policyInput?: ReviewerPolicy,
): Analysis {
	const policy = requirePolicy(policyInput);
	const results: PrResult[] = [];
	const truncatedPrs: number[] = [];
	let nonDraft = 0;
	let scopedPrs = 0;

	for (const pr of cache.prs) {
		if (options.branch && pr.baseRefName !== options.branch) continue;
		if (pr.isDraft && !options.includeDrafts) continue;
		scopedPrs++;
		if (!pr.isDraft) nonDraft++;

		const historyTruncated =
			connectionCapped(pr.reviews) || connectionCapped(pr.comments) || connectionCapped(pr.reviewThreads);
		if (historyTruncated) truncatedPrs.push(pr.number);
		if (!isSingleApprovalCandidate(pr, policy)) continue;

		const state = approvalState(pr, policy);
		const approval = state.approvals[0];
		const activity = collaborationActivity(pr, policy, options.viewer);
		const lastCommitterCommentAt = maxTime(activity.committer.map((mark) => mark.at));
		const lastAuthorResponseAt = maxTime(activity.author.map((mark) => mark.at));
		const laterCommitterComment = lastCommitterCommentAt > approval.at;
		const authorAnsweredLater =
			Boolean(lastAuthorResponseAt) && lastAuthorResponseAt >= lastCommitterCommentAt;
		const waitingOnAuthor =
			activity.unresolvedThreads > 0 || (laterCommitterComment && !authorAnsweredLater);
		const pendingCommenters = activity.committer
			.filter(
				(mark) =>
					mark.at > approval.at &&
					(!lastAuthorResponseAt || mark.at > lastAuthorResponseAt),
			)
			.map((mark) => mark.login);

		if (options.approver && approval.login !== options.approver) continue;
		if (options.status === "waiting" && !waitingOnAuthor) continue;
		if (options.status === "clear" && waitingOnAuthor) continue;

		// "Have I already commented?" A comment or a COMMENTED review both count:
		// GitHub records a bare reply as a COMMENTED review with no body threads, and
		// treating only issue comments as "mine" would under-report real participation.
		const viewerLastCommentAt = maxTime(activity.viewer.map((mark) => mark.at));
		const viewerCommentCount = activity.viewer.length;
		if (options.commentedByViewer && !viewerCommentCount) continue;
		if (options.notCommentedByViewer && viewerCommentCount) continue;

		const labels = (pr.labels?.nodes ?? []).map((label) => label.name).filter(Boolean);
		const headOid = pr.headRefOid || pr.commits?.nodes?.[0]?.commit?.oid || "";
		results.push({
			number: pr.number,
			title: pr.title,
			url: pr.url,
			author: pr.author?.login ?? null,
			approver: approval.login,
			approvalAt: approval.at,
			base: pr.baseRefName,
			updatedAt: pr.updatedAt,
			approvalStale: Boolean(headOid && approval.commit && approval.commit !== headOid),
			waitingOnAuthor,
			pendingCommenters: [...new Set(pendingCommenters)].sort(),
			lastCommitterCommentAt,
			lastAuthorResponseAt,
			unresolvedThreads: activity.unresolvedThreads,
			requested: [
				...new Set(
					(pr.reviewRequests?.nodes ?? [])
						.map((request) => request.requestedReviewer?.login ?? request.requestedReviewer?.name)
						.filter((login): login is string => Boolean(login)),
				),
			].sort(),
			approvalLabels: labels.filter((label) => label.startsWith("approval:")),
			blockingLabels: labels.filter((label) => label.startsWith("hold:")),
			viewerLastCommentAt,
			viewerCommentCount,
			mergeable: pr.mergeable ?? "UNKNOWN",
			mergeStateStatus: pr.mergeStateStatus ?? "UNKNOWN",
			checksState: pr.statusCheckRollup?.state ?? "UNKNOWN",
			historyTruncated: historyTruncated || !pr.comments || !pr.reviewThreads,
			metadataTruncated: connectionCapped(pr.labels) || connectionCapped(pr.reviewRequests),
		});
	}

	results.sort(compareResults(options.sort ?? "oldest"));
	return {
		totalPrs: cache.prs.length,
		scopedPrs,
		nonDraft,
		singleApproval: results.length,
		waitingOnAuthor: results.filter((result) => result.waitingOnAuthor).length,
		noPendingFeedback: results.filter((result) => !result.waitingOnAuthor).length,
		results,
		fetchedAt: cache.fetchedAt,
		truncatedPrs: [...new Set(truncatedPrs)].sort((a, b) => a - b),
		committerCount: policy.committers.size,
		committersFetchedAt: policy.fetchedAt ?? "",
	};
}

/**
 * Markdown link. Emitted as source text rather than OSC 8 escapes: the report is
 * parsed by the Markdown component, which owns the terminal link rendering, so
 * the stored/greppable text stays readable instead of carrying escape bytes
 * (which print mode previously leaked). An empty URL degrades to bare text.
 */
export function linked(text: string, url: string, markdownLinks: boolean): string {
	if (!markdownLinks || !url) return text;
	// A parenthesis or space in the URL (GitHub logins cannot contain these, but
	// titles and query strings can) must not close the target early.
	const target = url.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/ /g, "%20");
	return `[${text}](${target})`;
}

/**
 * A cell must stay on one line and must not contain a pipe, or the GFM row breaks.
 * `clip` is applied AFTER escaping so the escape sequence itself cannot be cut.
 */
function cell(value: string, width = 90): string {
	const clipped = value.length <= width ? value : value.slice(0, width - 1) + "…";
	return clipped.replace(/\|/g, "\\|");
}

function shortDate(value: string): string {
	return value ? value.slice(0, 10) : "-";
}

/**
 * GFM table. Pi's Markdown component renders it as a box-drawn table with
 * width-aware cell wrapping in the TUI, so the renderer no longer hand-pads
 * columns; print mode and `--json` consumers still get plain, greppable text.
 */
function table(rows: PrResult[], viewer?: string): string {
	const showMine = Boolean(viewer);
	const lines = [
		showMine ? "| # | approver | feedback | mine | base | updated | title |" : "| # | approver | feedback | base | updated | title |",
		showMine ? "|---|---|---|---|---|---|---|" : "|---|---|---|---|---|---|",
	];
	for (const row of rows) {
		const feedback = row.waitingOnAuthor
			? `waiting: ${row.pendingCommenters.join(", ") || `${row.unresolvedThreads} unresolved`}`
			: "no later feedback";
		const markers = [row.approvalStale ? " [stale approval]" : "", row.historyTruncated ? " [history capped]" : ""].join("");
		// An explicit "-" rather than a blank cell: an empty cell is ambiguous
		// between "I have not commented" and "this was not checked".
		const mine = row.viewerCommentCount
			? `commented ${shortDate(row.viewerLastCommentAt ?? "")}` +
				(row.viewerCommentCount > 1 ? ` (${row.viewerCommentCount})` : "")
			: "-";
		// Cells stay bare tags on purpose. Pi prints ` (url)` after any Markdown link
		// whose text differs from its target whenever OSC 8 is unavailable (tmux,
		// unrecognised terminals -- the default here), which pushes a URL onto its own
		// wrapped line and destroys the column. Links live in the summary lines below
		// the tables, where no column alignment can be broken.
		lines.push(
			showMine
				? `| ${cell(`#${row.number}`)} | ${cell(row.approver)} | ${cell(feedback)} | ${cell(mine)} | ${cell(row.base)} | ${cell(shortDate(row.updatedAt))} | ${cell(row.title + markers)} |`
				: `| ${cell(`#${row.number}`)} | ${cell(row.approver)} | ${cell(feedback)} | ${cell(row.base)} | ${cell(shortDate(row.updatedAt))} | ${cell(row.title + markers)} |`,
		);
	}
	if (!rows.length) lines.push(showMine ? "| _(none)_ | | | | | | |" : "| _(none)_ | | | | | |");
	return lines.join("\n");
}

/**
 * Links every `#<number>` that has a known URL as a Markdown link `[#34286](url)`.
 *
 * By default GFM table rows (lines starting with `|`) are skipped: Pi appends
 * ` (url)` to a Markdown link whose text differs from its target when OSC 8 is
 * unavailable, pushing a URL onto its own wrapped line and destroying the column.
 * Pass `includeTables: true` when the terminal supports OSC 8 — the link then
 * renders as just the visible text with no fallback URL, so alignment is safe.
 */
export function linkifyPrNumbers(
	text: string,
	linkMap: Record<string, string>,
	options?: { includeTables?: boolean },
): string {
	const includeTables = options?.includeTables ?? false;
	const linkify = (s: string): string =>
		s.replace(/#\d+/g, (tag) => {
			const url = linkMap[tag];
			return url ? linked(tag, url, true) : tag;
		});
	if (includeTables) return linkify(text);
	return text.split("\n").map((line) => (line.startsWith("|") ? line : linkify(line))).join("\n");
}

/** "clear" means no outstanding feedback heuristic, NOT merge-ready. */
export function report(
	analysis: Analysis,
	options: { markdownLinks?: boolean; viewer?: string } = {},
): string {
	const markdownLinks = options.markdownLinks === true;
	const viewer = options.viewer;
	const lines = [
		`openssl/openssl: ${analysis.singleApproval} PR(s) with exactly one standing committer approval`,
		`scanned ${analysis.totalPrs} open PRs; ${analysis.scopedPrs} in scope (${analysis.nonDraft} non-draft), cache from ${analysis.fetchedAt}`,
		`approvers = ${analysis.committerCount} OSSLP commit-group members` +
			(analysis.committersFetchedAt ? ` (roster fetched ${analysis.committersFetchedAt})` : "") +
			"; GitHub authorAssociation is NOT used",
		`  waiting for author response / unresolved feedback: ${analysis.waitingOnAuthor}`,
		`  no later committer feedback (not a merge-readiness verdict): ${analysis.noPendingFeedback}`,
	];
	if (viewer) {
		// Split by whether you already spoke up, so an uncommented PR stands out rather
		// than hiding among PRs you have already weighed in on.
		const mine = analysis.results.filter((result) => result.viewerCommentCount > 0).length;
		lines.push(`  commented by ${viewer}: ${mine}; not yet commented: ${analysis.results.length - mine}`);
	}
	lines.push("");
	const clear = analysis.results.filter((result) => !result.waitingOnAuthor);
	const waiting = analysis.results.filter((result) => result.waitingOnAuthor);
	if (clear.length) {
		lines.push(`== no outstanding feedback (${clear.length}) ==`);
		lines.push(table(clear, viewer), "");
	}
	if (waiting.length) {
		lines.push(`== waiting on author / unresolved feedback (${waiting.length}) ==`);
		lines.push(table(waiting, viewer), "");
	}
	if (!analysis.results.length) lines.push("(none)", "");
	if (analysis.truncatedPrs.length) {
		lines.push(
			`! Capped history in scope: ${analysis.truncatedPrs.map((number) => linked(`#${number}`, `https://github.com/openssl/openssl/pull/${number}`, markdownLinks)).join(", ")}. ` +
				"Candidates are re-fetched completely; other PRs are marked rather than silently trusted.",
		);
	}
	const stale = analysis.results.filter((result) => result.approvalStale);
	if (stale.length) {
		lines.push(
			`* Approval predates current head: ${stale.map((result) => linked(`#${result.number}`, result.url, markdownLinks)).join(", ")}`,
		);
	}
	// No separate per-row link list: the tables already carry every `#N`, and
	// repeating them would double the report. Links are emitted inline wherever a
	// line has no fixed columns -- the summary notes below -- so a clickable tag is
	// always present without breaking table alignment.
	return lines.join("\n");
}
