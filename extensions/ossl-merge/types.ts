/** Shared GitHub/cache/result types. No runtime dependencies. */

export interface RawReview {
	author: { login: string } | null;
	authorAssociation: string | null;
	state: string;
	submittedAt: string | null;
	commit?: { oid: string } | null;
}

export interface RawComment {
	author: { login: string } | null;
	authorAssociation: string | null;
	createdAt: string | null;
}

export interface RawReviewThread {
	isResolved: boolean;
	isOutdated: boolean;
	comments: {
		totalCount?: number;
		nodes: RawComment[];
	};
}

export interface RawPr {
	id: string;
	number: number;
	title: string;
	url: string;
	isDraft: boolean;
	baseRefName: string;
	reviewDecision: string | null;
	updatedAt: string;
	headRefOid: string;
	mergeable?: string | null;
	mergeStateStatus?: string | null;
	author: { login: string } | null;
	labels: { totalCount?: number; nodes: { name: string }[] };
	commits: { nodes: { commit: { oid: string } }[] };
	reviews: { totalCount?: number; nodes: RawReview[] };
	reviewRequests: {
		totalCount?: number;
		nodes: { requestedReviewer: { login?: string; name?: string } | null }[];
	};
	/** Fetched only for exactly-one-approval candidates. */
	comments?: { totalCount?: number; nodes: RawComment[] };
	reviewThreads?: { totalCount?: number; nodes: RawReviewThread[] };
	statusCheckRollup?: { state: string } | null;
}

export interface Cache {
	schemaVersion: number;
	repo: string;
	fetchedAt: string;
	fullFetchedAt: string;
	pages: number;
	complete: boolean;
	prs: RawPr[];
}

export interface StandingReview {
	login: string;
	state: "APPROVED" | "CHANGES_REQUESTED" | "DISMISSED";
	at: string;
	commit: string;
	association: string;
}

export interface PrResult {
	number: number;
	title: string;
	url: string;
	author: string | null;
	approver: string;
	approvalAt: string;
	base: string;
	updatedAt: string;
	approvalStale: boolean;
	waitingOnAuthor: boolean;
	pendingCommenters: string[];
	lastCommitterCommentAt: string;
	lastAuthorResponseAt: string;
	unresolvedThreads: number;
	requested: string[];
	approvalLabels: string[];
	blockingLabels: string[];
	/** Timestamp of the viewer's latest comment/review on this PR, or null if none. */
	viewerLastCommentAt: string | null;
	/** Number of the viewer's own comments and COMMENTED reviews on this PR. */
	viewerCommentCount: number;
	mergeable: string;
	mergeStateStatus: string;
	checksState: string;
	historyTruncated: boolean;
	metadataTruncated: boolean;
}

export interface Analysis {
	/** All open PRs in the cache, before view filters. */
	totalPrs: number;
	/** PRs left after draft/branch scope filters. */
	scopedPrs: number;
	nonDraft: number;
	singleApproval: number;
	waitingOnAuthor: number;
	noPendingFeedback: number;
	results: PrResult[];
	fetchedAt: string;
	/** Every selected-scope PR with capped history, not just matches. */
	truncatedPrs: number[];
	/** Provenance of the committer rule, so the numbers are auditable. */
	committerCount: number;
	committersFetchedAt: string;
}

export type RefreshMode = "auto" | "never" | "incremental" | "full";
export type StatusFilter = "all" | "clear" | "waiting";
export type SortMode = "oldest" | "newest" | "updated" | "approver";

export interface ViewOptions {
	includeDrafts?: boolean;
	branch?: string;
	status?: StatusFilter;
	sort?: SortMode;
	approver?: string;
	/** The authenticated GitHub login, so per-PR "have I commented?" is answerable. */
	viewer?: string;
	/** Keep only PRs this viewer has already commented on. */
	commentedByViewer?: boolean;
	/** Keep only PRs this viewer has not commented on yet. */
	notCommentedByViewer?: boolean;
}
