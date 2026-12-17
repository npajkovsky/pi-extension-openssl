import assert from "node:assert/strict";
import test from "node:test";
import { analyse, approvalState, linkifyPrNumbers, report, standingReviews, type ReviewerPolicy } from "../analysis.ts";

/** Roster used by these fixtures: the eligible logins below, exactly as OSSLP would return them. */
function policyOf(...logins: string[]): ReviewerPolicy {
	return { committers: new Set(logins.map((login) => login.toLowerCase())) };
}
const ESTR = policyOf("esyr", "t8m", "nhorman", "andrewkdinh", "bob-beck", "jogme", "paulidale", "levitte", "bukka", "Sashan", "ig us68");

import type { Cache, RawComment, RawPr, RawReview } from "../types.ts";

function review(
	login: string,
	state: string,
	submittedAt: string,
	association = "MEMBER",
	commit = "head",
): RawReview {
	return { author: { login }, authorAssociation: association, state, submittedAt, commit: { oid: commit } };
}

function comment(login: string, createdAt: string, association = "MEMBER"): RawComment {
	return { author: { login }, authorAssociation: association, createdAt };
}

function fixture(overrides: Partial<RawPr> = {}): RawPr {
	return {
		id: "PR_1",
		number: 1,
		title: "fixture",
		url: "https://github.com/openssl/openssl/pull/1",
		isDraft: false,
		baseRefName: "master",
		reviewDecision: "REVIEW_REQUIRED",
		updatedAt: "2026-01-04T00:00:00Z",
		headRefOid: "head",
		mergeable: "MERGEABLE",
		mergeStateStatus: "BLOCKED",
		author: { login: "author" },
		labels: { totalCount: 0, nodes: [] },
		commits: { nodes: [{ commit: { oid: "head" } }] },
		reviews: { totalCount: 0, nodes: [] },
		reviewRequests: { totalCount: 0, nodes: [] },
		comments: { totalCount: 0, nodes: [] },
		reviewThreads: { totalCount: 0, nodes: [] },
		statusCheckRollup: { state: "SUCCESS" },
		...overrides,
	};
}

function cacheOf(...prs: RawPr[]): Cache {
	return {
		schemaVersion: 2,
		repo: "openssl/openssl",
		fetchedAt: "2026-01-05T00:00:00Z",
		fullFetchedAt: "2026-01-05T00:00:00Z",
		pages: 1,
		complete: true,
		prs,
	};
}

function withReviews(...reviews: RawReview[]): RawPr {
	return fixture({ reviews: { totalCount: reviews.length, nodes: reviews } });
}

test("a later COMMENTED or PENDING review does not cancel an approval", () => {
	const pr = withReviews(
		review("esyr", "APPROVED", "2026-01-01T00:00:00Z"),
		review("esyr", "COMMENTED", "2026-01-02T00:00:00Z"),
		review("esyr", "PENDING", "2026-01-03T00:00:00Z"),
	);
	assert.equal(approvalState(pr, ESTR).approvals.length, 1);
	assert.equal(analyse(cacheOf(pr), {}, ESTR).singleApproval, 1);
});

test("changes requested followed by approval is one standing approval", () => {
	const pr = withReviews(
		review("esyr", "CHANGES_REQUESTED", "2026-01-01T00:00:00Z"),
		review("esyr", "APPROVED", "2026-01-02T00:00:00Z"),
	);
	const state = approvalState(pr, ESTR);
	assert.equal(state.approvals.length, 1);
	assert.equal(state.changes.length, 0);
	assert.equal(analyse(cacheOf(pr), {}, ESTR).singleApproval, 1);
});

test("approval followed by changes requested is excluded", () => {
	const pr = withReviews(
		review("esyr", "APPROVED", "2026-01-01T00:00:00Z"),
		review("esyr", "CHANGES_REQUESTED", "2026-01-02T00:00:00Z"),
	);
	assert.equal(analyse(cacheOf(pr), {}, ESTR).singleApproval, 0);
});

test("dismissed approval is not standing", () => {
	const pr = withReviews(
		review("esyr", "APPROVED", "2026-01-01T00:00:00Z"),
		review("esyr", "DISMISSED", "2026-01-02T00:00:00Z"),
	);
	assert.equal(analyse(cacheOf(pr), {}, ESTR).singleApproval, 0);
});

test("repeat decisions count once and two eligible approvers are not single-approval", () => {
	const one = withReviews(
		review("esyr", "APPROVED", "2026-01-01T00:00:00Z"),
		review("esyr", "APPROVED", "2026-01-02T00:00:00Z"),
	);
	assert.equal(analyse(cacheOf(one), {}, ESTR).singleApproval, 1);
	const two = withReviews(
		review("esyr", "APPROVED", "2026-01-01T00:00:00Z"),
		review("t8m", "APPROVED", "2026-01-02T00:00:00Z"),
	);
	assert.equal(analyse(cacheOf(two), {}, ESTR).singleApproval, 0);
});

test("external and bot approvals do not count as committer approvals", () => {
	const externalOnly = withReviews(review("outside", "APPROVED", "2026-01-01T00:00:00Z", "CONTRIBUTOR"));
	assert.equal(analyse(cacheOf(externalOnly), {}, ESTR).singleApproval, 0);
	const oneMemberPlusExternal = withReviews(
		review("esyr", "APPROVED", "2026-01-01T00:00:00Z"),
		review("outside", "APPROVED", "2026-01-02T00:00:00Z", "CONTRIBUTOR"),
		review("dependabot[bot]", "APPROVED", "2026-01-03T00:00:00Z"),
	);
	assert.equal(analyse(cacheOf(oneMemberPlusExternal), {}, ESTR).singleApproval, 1);
	assert.equal(approvalState(oneMemberPlusExternal, ESTR).externalApprovals.length, 2);
});

test("approval against an older head is flagged", () => {
	const pr = withReviews(review("esyr", "APPROVED", "2026-01-01T00:00:00Z", "MEMBER", "old"));
	assert.equal(analyse(cacheOf(pr), {}, ESTR).results[0].approvalStale, true);
});

test("committer feedback after approval waits for author, and a later author reply clears it", () => {
	const base = withReviews(review("esyr", "APPROVED", "2026-01-01T00:00:00Z"));
	const waiting = fixture({
		...base,
		comments: { totalCount: 1, nodes: [comment("t8m", "2026-01-02T00:00:00Z")] },
	});
	const waitingResult = analyse(cacheOf(waiting), {}, ESTR).results[0];
	assert.equal(waitingResult.waitingOnAuthor, true);
	assert.deepEqual(waitingResult.pendingCommenters, ["t8m"]);

	const answered = fixture({
		...base,
		comments: {
			totalCount: 2,
			nodes: [comment("t8m", "2026-01-02T00:00:00Z"), comment("author", "2026-01-03T00:00:00Z", "CONTRIBUTOR")],
		},
	});
	const answeredResult = analyse(cacheOf(answered), {}, ESTR).results[0];
	assert.equal(answeredResult.waitingOnAuthor, false);
	assert.deepEqual(answeredResult.pendingCommenters, []);
});

test("unresolved current review threads mean outstanding feedback; resolved/outdated do not", () => {
	const base = withReviews(review("esyr", "APPROVED", "2026-01-01T00:00:00Z"));
	const unresolved = fixture({
		...base,
		reviewThreads: {
			totalCount: 1,
			nodes: [{ isResolved: false, isOutdated: false, comments: { totalCount: 0, nodes: [] } }],
		},
	});
	assert.equal(analyse(cacheOf(unresolved), {}, ESTR).results[0].waitingOnAuthor, true);
	const resolved = fixture({
		...base,
		reviewThreads: {
			totalCount: 2,
			nodes: [
				{ isResolved: true, isOutdated: false, comments: { totalCount: 0, nodes: [] } },
				{ isResolved: false, isOutdated: true, comments: { totalCount: 0, nodes: [] } },
			],
		},
	});
	assert.equal(analyse(cacheOf(resolved), {}, ESTR).results[0].waitingOnAuthor, false);
});

test("inline thread comments participate in author-response tracking", () => {
	const pr = withReviews(review("esyr", "APPROVED", "2026-01-01T00:00:00Z"));
	pr.reviewThreads = {
		totalCount: 1,
		nodes: [
			{
				isResolved: true,
				isOutdated: false,
				comments: {
					totalCount: 2,
					nodes: [comment("t8m", "2026-01-02T00:00:00Z"), comment("author", "2026-01-03T00:00:00Z", "CONTRIBUTOR")],
				},
			},
		],
	};
	assert.equal(analyse(cacheOf(pr), {}, ESTR).results[0].waitingOnAuthor, false);
});

test("drafts, branch, approver, status and sort options are effective", () => {
	const approved = (number: number, login: string, baseRefName = "master") =>
		fixture({
			id: `PR_${number}`,
			number,
			baseRefName,
			reviews: { totalCount: 1, nodes: [review(login, "APPROVED", "2026-01-01T00:00:00Z")] },
		});
	const draft = { ...approved(3, "esyr"), isDraft: true };
	const all = cacheOf(approved(1, "esyr"), approved(2, "t8m", "openssl-4.0"), draft);
	assert.equal(analyse(all, {}, ESTR).singleApproval, 2);
	assert.equal(analyse(all, { includeDrafts: true }, ESTR).singleApproval, 3);
	assert.equal(analyse(all, { includeDrafts: true, branch: "openssl-4.0" }, ESTR).singleApproval, 1);
	assert.equal(analyse(all, { approver: "t8m" }, ESTR).singleApproval, 1);
	assert.deepEqual(analyse(all, { sort: "newest" }, ESTR).results.map((result) => result.number), [2, 1]);
	assert.equal(analyse(all, { status: "waiting" }, ESTR).singleApproval, 0);
	assert.equal(analyse(all, { status: "clear" }, ESTR).singleApproval, 2);
});

test("capped history is recorded even for PRs that are not selected", () => {
	const notCandidate = fixture({
		reviews: { totalCount: 101, nodes: [] },
	});
	const analysis = analyse(cacheOf(notCandidate), {}, ESTR);
	assert.equal(analysis.singleApproval, 0);
	assert.deepEqual(analysis.truncatedPrs, [1]);
});

test("standing review ordering is chronological, not input order", () => {
	const reviews = [
		review("esyr", "APPROVED", "2026-01-02T00:00:00Z"),
		review("esyr", "CHANGES_REQUESTED", "2026-01-01T00:00:00Z"),
	];
	assert.equal(standingReviews(reviews).get("esyr")?.state, "APPROVED");
});

test("a GitHub MEMBER who is not an OSSLP committer is NOT counted as approving", () => {
	// quarckster is authorAssociation=MEMBER on #30592 and #34296 but is not in the
	// commit group, so those PRs must not look like single committer approvals.
	const pr = withReviews(review("quarckster", "APPROVED", "2026-01-01T00:00:00Z", "MEMBER"));
	assert.equal(analyse(cacheOf(pr), {}, policyOf("esyr", "t8m")).singleApproval, 0);
	assert.equal(analyse(cacheOf(pr), {}, policyOf("quarckster")).singleApproval, 1);
	assert.equal(approvalState(pr, policyOf("esyr", "t8m")).externalApprovals.length, 1);
});

test("a committer's association value is irrelevant; only OSSLP membership matters", () => {
	// Even with a weak association, a known committer approval counts.
	const pr = withReviews(review("esyr", "APPROVED", "2026-01-01T00:00:00Z", "NONE"));
	assert.equal(analyse(cacheOf(pr), {}, policyOf("esyr")).singleApproval, 1);
});

test("non-committer comments are not committer feedback", () => {
	const pr = fixture({
		reviews: { totalCount: 1, nodes: [review("esyr", "APPROVED", "2026-01-01T00:00:00Z")] },
		comments: { totalCount: 1, nodes: [comment("baentsch", "2026-01-02T00:00:00Z")] },
	});
	// baentsch is MEMBER but not a committer: this must not look like waiting.
	assert.equal(analyse(cacheOf(pr), {}, policyOf("esyr", "t8m")).results[0].waitingOnAuthor, false);
	assert.equal(analyse(cacheOf(pr), {}, policyOf("esyr", "t8m", "baentsch")).results[0].waitingOnAuthor, true);
});

test("analysis refuses to run without an OSSLP roster instead of falling back to associations", () => {
	const pr = withReviews(review("esyr", "APPROVED", "2026-01-01T00:00:00Z"));
	assert.throws(() => analyse(cacheOf(pr)), /committer roster required/);
});

test("reports list every row and never append '... N more'", () => {
	// 60 single-approval PRs: the old default of 20 rows would have cut this to a
	// "... 40 more" line, hiding most of the answer.
	const prs = Array.from({ length: 60 }, (_, index) =>
		fixture({
			id: `PR_${index + 1}`,
			number: index + 1,
			title: `pr ${index + 1}`,
			reviews: { totalCount: 1, nodes: [review("esyr", "APPROVED", "2026-01-01T00:00:00Z")] },
		}),
	);
	const analysis = analyse(cacheOf(...prs), {}, ESTR);
	const text = report(analysis);
	assert.equal(analysis.singleApproval, 60);
	assert.doesNotMatch(text, /\.\.\.\s*\d+\s+more/);
	assert.doesNotMatch(text, /showing \d+/);
	for (const pr of prs) assert.match(text, new RegExp(`\\| #${pr.number} \\|`));
	// One table row per PR, not a padded plain-text line.
	assert.equal(text.split("\n").filter((line) => /^\| #\d+ \|/.test(line)).length, 60);
});

test("the counts report is equally untruncated", () => {
	// counts live in index.ts, so this guards the shared invariant it relies on:
	// no renderer may reintroduce a limit parameter.
	const prs = Array.from({ length: 40 }, (_, index) => fixture({ id: `PR_${index}`, number: index + 1 }));
	const analysis = analyse(cacheOf(...prs), {}, ESTR);
	assert.equal(analysis.singleApproval, 0);
	assert.doesNotMatch(report(analysis), /\.\.\.\s*\d+\s+more/);
});

test("table cells stay bare tags so OSC 8-off terminals keep the columns aligned", () => {
	// Pi prints ` (url)` after a Markdown link whose text differs from its target
	// when OSC 8 is unavailable; inside a cell that URL wraps onto its own line and
	// destroys the column. Links therefore never enter a table cell.
	const pr = fixture({
		number: 34286,
		url: "https://github.com/openssl/openssl/pull/34286",
		reviews: { totalCount: 1, nodes: [review("esyr", "APPROVED", "2026-01-01T00:00:00Z")] },
	});
	const text = report(analyse(cacheOf(pr), {}, ESTR), { markdownLinks: true });
	const row = text.split("\n").find((line) => line.startsWith("| #34286"));
	assert.ok(row, "expected a table row for the PR");
	assert.match(row!, /^\| #34286 \| esyr \|/);
	assert.doesNotMatch(row!, /\]\s*\(/, "no Markdown link may appear in a table cell");
	assert.equal(row!.split("|").length - 2, 6, "row stays six columns");
});

test("plain output has no escape sequences and is byte-identical to the unlinked report", () => {
	const pr = fixture({
		number: 34286,
		url: "https://github.com/openssl/openssl/pull/34286",
		reviews: { totalCount: 1, nodes: [review("esyr", "APPROVED", "2026-01-01T00:00:00Z")] },
	});
	const analysis = analyse(cacheOf(pr), {}, ESTR);
	const plain = report(analysis);
	assert.equal(report(analysis, { markdownLinks: false }), plain);
	assert.doesNotMatch(plain, /\x1b/);
});

test("linkification only touches PR numbers whose URL is known", () => {
	const pr = fixture({
		number: 1,
		title: "regression from #34286",
		reviews: { totalCount: 1, nodes: [review("esyr", "APPROVED", "2026-01-01T00:00:00Z")] },
	});
	const linkMap = { "#1": pr.url };
	const mapped = linkifyPrNumbers("see #1 and #34286", linkMap);
	assert.equal(mapped, "see [#1](https://github.com/openssl/openssl/pull/1) and #34286");
	// An unmapped number in a title is never invented into a link.
	assert.doesNotMatch(mapped, /pull\/34286/);
});

test("linkifyPrNumbers emits Markdown links and leaves unmapped numbers alone", () => {
	const text = "#34286 esyr\ntitle mentions #34286 and an unmapped #999";
	const linkMap = { "#34286": "https://github.com/openssl/openssl/pull/34286" };
	assert.equal(
		linkifyPrNumbers(text, linkMap),
		"[#34286](https://github.com/openssl/openssl/pull/34286) esyr\ntitle mentions " +
			"[#34286](https://github.com/openssl/openssl/pull/34286) and an unmapped #999",
	);
	// A title mention points at the same PR, never at an unmapped URL.
	assert.doesNotMatch(linkifyPrNumbers(text, linkMap), /pull\/999/);
	// No escape bytes: print mode stays clean.
	assert.doesNotMatch(linkifyPrNumbers(text, linkMap), /\x1b/);
});

test("linkifyPrNumbers skips GFM table rows by default", () => {
	const text = "summary #34286\n| #34286 | esyr |\n|---|---|\nnote #34286";
	const linkMap = { "#34286": "https://github.com/openssl/openssl/pull/34286" };
	const result = linkifyPrNumbers(text, linkMap);
	// Summary and note lines get linked.
	assert.match(result, /^summary \[#34286\]/);
	assert.match(result, /note \[#34286\]/);
	// Table rows stay bare.
	assert.match(result, /\| #34286 \| esyr \|/);
});

test("linkifyPrNumbers linkifies table rows when includeTables is true", () => {
	const text = "summary #34286\n| #34286 | esyr |";
	const linkMap = { "#34286": "https://github.com/openssl/openssl/pull/34286" };
	const result = linkifyPrNumbers(text, linkMap, { includeTables: true });
	// Both lines get linked.
	assert.match(result, /^summary \[#34286\]/);
	assert.match(result, /\| \[#34286\]\(https:\/\/github\.com\/openssl\/openssl\/pull\/34286\) \| esyr \|/);
});

test("the stale-approval note carries Markdown links outside any table", () => {
	const pr = fixture({
		number: 34286,
		url: "https://github.com/openssl/openssl/pull/34286",
		headRefOid: "newer-head",
		reviews: { totalCount: 1, nodes: [review("esyr", "APPROVED", "2026-01-01T00:00:00Z", "MEMBER", "older-head")] },
	});
	const text = report(analyse(cacheOf(pr), {}, ESTR), { markdownLinks: true });
	// The note line is free-form, so a clickable link is safe there.
	assert.match(text, /\* Approval predates current head: \[#34286\]\(https:\/\/github\.com\/openssl\/openssl\/pull\/34286\)/);
	// No escapes: print mode stays clean.
	assert.doesNotMatch(text, /\x1b/);
});

test("report rows are GFM table rows, which the TUI renders as a boxed table", () => {
	const pr = fixture({
		number: 34286,
		title: "fix crash in apps/x509",
		baseRefName: "openssl-3.5",
		reviews: { totalCount: 1, nodes: [review("esyr", "APPROVED", "2026-01-01T00:00:00Z")] },
	});
	const lines = report(analyse(cacheOf(pr), {}, ESTR)).split("\n");
	const header = lines.findIndex((line) => line.startsWith("| # |"));
	assert.ok(header >= 0, "expected a GFM header row");
	assert.equal(lines[header + 1], "|---|---|---|---|---|---|");
	const row = lines[header + 2];
	assert.equal(row.split("|").length - 2, 6, "table must have exactly six columns");
	assert.match(row, /^\| #34286 \| esyr \| no later feedback \| openssl-3\.5 \| 2026-01-04 \| fix crash in apps\/x509 \|$/);
});

test("a title containing a pipe cannot break the table row", () => {
	const pr = fixture({
		title: "a|b c",
		reviews: { totalCount: 1, nodes: [review("esyr", "APPROVED", "2026-01-01T00:00:00Z")] },
	});
	const row = report(analyse(cacheOf(pr), {}, ESTR))
		.split("\n")
		.find((line) => line.startsWith("| #1 |"));
	assert.ok(row);
	// The escaped pipe still leaves exactly six cells.
	assert.equal(row.split("|").length - 2 - (row.match(/\\\|/g) ?? []).length, 6);
	assert.match(row, /a\\\|b c/);
});

test("an empty result prints (none) and no empty table", () => {
	// Sections are only emitted when they have rows, so a zero-result report must
	// not leave a header-only table (or a placeholder row) behind.
	const analysis = analyse(cacheOf(fixture()), {}, ESTR);
	assert.equal(analysis.singleApproval, 0);
	const lines = report(analysis).split("\n");
	assert.ok(lines.includes("(none)"));
	assert.ok(!lines.some((line) => line.startsWith("| # |")));
});

// --- viewer "have I commented?" -------------------------------------------

function withCommenter(login: string, at: string, overrides: Partial<RawPr> = {}): RawPr {
	return fixture({
		reviews: { totalCount: 1, nodes: [review("esyr", "APPROVED", "2026-01-01T00:00:00Z")] },
		comments: { totalCount: 1, nodes: [comment(login, at)] },
		...overrides,
	});
}

test("viewer activity is recorded without requiring committer status", () => {
	// The viewer here is NOT in the roster on purpose: "have I commented" must not
	// depend on the committer rule.
	const pr = withCommenter("outsider", "2026-01-02T00:00:00Z");
	const analysis = analyse(cacheOf(pr), { viewer: "outsider" }, ESTR);
	assert.equal(analysis.results[0].viewerCommentCount, 1);
	assert.equal(analysis.results[0].viewerLastCommentAt, "2026-01-02T00:00:00Z");
});

test("viewer matching is case-insensitive, like the rest of the extension", () => {
	const pr = withCommenter("Outsider", "2026-01-02T00:00:00Z");
	const analysis = analyse(cacheOf(pr), { viewer: "outsider" }, ESTR);
	assert.equal(analysis.results[0].viewerCommentCount, 1);
});

test("a COMMENTED review counts as the viewer's own comment", () => {
	const pr = withReviews(
		review("esyr", "APPROVED", "2026-01-01T00:00:00Z"),
		review("npajkovsky", "COMMENTED", "2026-01-02T00:00:00Z"),
	);
	const analysis = analyse(cacheOf(pr), { viewer: "npajkovsky" }, ESTR);
	assert.equal(analysis.results[0].viewerCommentCount, 1);
	assert.equal(analysis.results[0].viewerLastCommentAt, "2026-01-02T00:00:00Z");
});

test("no viewer means no per-row attribution rather than a guess", () => {
	const pr = withCommenter("outsider", "2026-01-02T00:00:00Z");
	const analysis = analyse(cacheOf(pr), {}, ESTR);
	assert.equal(analysis.results[0].viewerCommentCount, 0);
	assert.equal(analysis.results[0].viewerLastCommentAt, "");
});

test("--mine keeps only PRs the viewer commented on", () => {
	const mine = withCommenter("npajkovsky", "2026-01-02T00:00:00Z");
	const theirs = withCommenter("someone-else", "2026-01-02T00:00:00Z", { id: "PR_2", number: 2 });
	const analysis = analyse(cacheOf(mine, theirs), { viewer: "npajkovsky", commentedByViewer: true }, ESTR);
	assert.deepEqual(
		analysis.results.map((row) => row.number),
		[1],
	);
});

test("--uncommented keeps only PRs the viewer has not touched", () => {
	const mine = withCommenter("npajkovsky", "2026-01-02T00:00:00Z");
	const theirs = withCommenter("someone-else", "2026-01-02T00:00:00Z", { id: "PR_2", number: 2 });
	const analysis = analyse(cacheOf(mine, theirs), { viewer: "npajkovsky", notCommentedByViewer: true }, ESTR);
	assert.deepEqual(
		analysis.results.map((row) => row.number),
		[2],
	);
});

test("the report gains a 'mine' column and a commented/not-yet split when a viewer is known", () => {
	const mine = withCommenter("npajkovsky", "2026-01-02T00:00:00Z");
	const theirs = withCommenter("someone-else", "2026-01-02T00:00:00Z", { id: "PR_2", number: 2 });
	const text = report(analyse(cacheOf(mine, theirs), { viewer: "npajkovsky" }, ESTR), { viewer: "npajkovsky" });
	assert.match(text, /commented by npajkovsky: 1; not yet commented: 1/);
	assert.match(text, /^\| # \| approver \| feedback \| mine \| base \|/m);
	assert.match(text, /commented 2026-01-02/);
	// The uncommented row must be an explicit dash, not a blank cell.
	assert.match(text, /\| - \|/);
});

test("without a viewer the report keeps its original column set", () => {
	const pr = withCommenter("npajkovsky", "2026-01-02T00:00:00Z");
	const text = report(analyse(cacheOf(pr), {}, ESTR));
	assert.doesNotMatch(text, /mine/);
	assert.doesNotMatch(text, /commented by/);
	assert.match(text, /^\| # \| approver \| feedback \| base \| updated \| title \|$/m);
});
