import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { analyse, type ReviewerPolicy } from "../analysis.ts";

/** Fixtures' single approver is esyr, a real commit-group member. */
const POLICY: ReviewerPolicy = { committers: new Set(["esyr", "t8m"]) };
import {
	fetchFullCache,
	fetchIncrementalCache,
	isUsableCache,
	readCache,
	writeCacheAtomic,
	type ExecFn,
} from "../cache.ts";
import type { Cache, RawPr } from "../types.ts";

function rawPr(overrides: Partial<RawPr> = {}): RawPr {
	return {
		id: "PR_1",
		number: 1,
		title: "fixture",
		url: "https://github.com/openssl/openssl/pull/1",
		isDraft: false,
		baseRefName: "master",
		reviewDecision: "REVIEW_REQUIRED",
		updatedAt: "2026-01-01T00:00:00Z",
		headRefOid: "head",
		author: { login: "author" },
		labels: { totalCount: 0, nodes: [] },
		commits: { nodes: [{ commit: { oid: "head" } }] },
		reviews: {
			totalCount: 1,
			nodes: [
				{
					author: { login: "esyr" },
					authorAssociation: "MEMBER",
					state: "APPROVED",
					submittedAt: "2026-01-01T00:00:00Z",
					commit: { oid: "head" },
				},
			],
		},
		reviewRequests: { totalCount: 0, nodes: [] },
		comments: { totalCount: 0, nodes: [] },
		reviewThreads: { totalCount: 0, nodes: [] },
		...overrides,
	};
}

function cacheOf(pr: RawPr): Cache {
	return {
		schemaVersion: 2,
		repo: "openssl/openssl",
		fetchedAt: "2026-01-01T00:00:00Z",
		fullFetchedAt: "2026-01-01T00:00:00Z",
		pages: 1,
		complete: true,
		prs: [pr],
	};
}

function json(value: unknown) {
	return { stdout: JSON.stringify({ data: value }), stderr: "", code: 0 };
}

function indexPage(pr: RawPr, totalCount = 1) {
	return {
		repository: {
			pullRequests: {
				totalCount,
				pageInfo: { hasNextPage: false, endCursor: null },
				nodes: [{ id: pr.id, number: pr.number, updatedAt: pr.updatedAt, headRefOid: pr.headRefOid }],
			},
		},
	};
}

test("cache replacement is atomic and validates schema/completeness", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "openssl-pr-cache-test-"));
	const file = path.join(dir, "cache.json");
	const cache = cacheOf(rawPr());
	writeCacheAtomic(file, cache);
	assert.deepEqual(readCache(file), cache);
	assert.deepEqual(readdirSync(dir), ["cache.json"]);
	assert.equal(isUsableCache({ ...cache, complete: false }), false);
	assert.equal(isUsableCache({ ...cache, schemaVersion: 1 }), false);
	writeFileSync(file, "{broken");
	assert.equal(readCache(file), undefined);
});

test("incremental refresh with no changed PRs performs only the light index query", async () => {
	const pr = rawPr();
	let calls = 0;
	const exec: ExecFn = async (_command, args) => {
		calls++;
		assert.match(args.join(" "), /pullRequests/);
		return json(indexPage(pr));
	};
	const refreshed = await fetchIncrementalCache(exec, POLICY, cacheOf(pr));
	assert.equal(calls, 1);
	assert.equal(refreshed.prs[0], pr);
	assert.equal(refreshed.complete, true);
});

test("incremental refresh fetches base and collaboration data only for a changed PR", async () => {
	const old = rawPr();
	const fresh = rawPr({ updatedAt: "2026-01-02T00:00:00Z" });
	const calls: string[] = [];
	const exec: ExecFn = async (_command, args) => {
		const query = args.join(" ");
		calls.push(query);
		if (query.includes("pullRequests")) return json(indexPage(fresh));
		if (query.includes("reviewThreads")) {
			return json({
				nodes: [
					{
						id: fresh.id,
						number: fresh.number,
						comments: {
							totalCount: 1,
							nodes: [{ author: { login: "t8m" }, authorAssociation: "MEMBER", createdAt: "2026-01-03T00:00:00Z" }],
						},
						reviewThreads: { totalCount: 0, nodes: [] },
					},
				],
			});
		}
		return json({ nodes: [fresh] });
	};
	const refreshed = await fetchIncrementalCache(exec, POLICY, cacheOf(old));
	assert.equal(calls.length, 3);
	assert.equal(refreshed.prs[0].updatedAt, fresh.updatedAt);
	const result = analyse(refreshed, {}, POLICY).results[0];
	assert.equal(result.waitingOnAuthor, true);
	assert.deepEqual(result.pendingCommenters, ["t8m"]);
});

test("transient GraphQL failures are retried", async () => {
	const pr = rawPr();
	let calls = 0;
	const exec: ExecFn = async () => {
		calls++;
		if (calls === 1) return { stdout: "", stderr: "gh: HTTP 502", code: 1 };
		return json(indexPage(pr));
	};
	const refreshed = await fetchIncrementalCache(exec, POLICY, cacheOf(pr));
	assert.equal(refreshed.prs.length, 1);
	assert.equal(calls, 2);
});

test("an incomplete full fetch is rejected instead of cached", async () => {
	const pr = rawPr();
	const exec: ExecFn = async () =>
		json({
			repository: {
				pullRequests: {
					totalCount: 2,
					pageInfo: { hasNextPage: false, endCursor: null },
					nodes: [pr],
				},
			},
		});
	await assert.rejects(() => fetchFullCache(exec, POLICY), /incomplete/);
});

test("a valid full fetch obtains collaboration data for single-approval candidates", async () => {
	const pr = rawPr();
	let calls = 0;
	const exec: ExecFn = async (_command, args) => {
		calls++;
		if (args.join(" ").includes("reviewThreads")) {
			return json({
				nodes: [{ id: pr.id, number: pr.number, comments: { totalCount: 0, nodes: [] }, reviewThreads: { totalCount: 0, nodes: [] } }],
			});
		}
		return json({
			repository: {
				pullRequests: {
					totalCount: 1,
					pageInfo: { hasNextPage: false, endCursor: null },
					nodes: [pr],
				},
			},
		});
	};
	const refreshed = await fetchFullCache(exec, POLICY);
	assert.equal(calls, 3); // base page, final open-PR reconciliation, candidate collaboration
	assert.equal(refreshed.complete, true);
	assert.equal(analyse(refreshed, {}, POLICY).singleApproval, 1);
});
