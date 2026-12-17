/**
 * GitHub fetch and on-disk cache. No pi runtime imports, so this is testable.
 *
 * Full refresh: open PRs + latest reviews for every PR, then comments/threads
 * only for exactly-one-approval candidates. Incremental refresh: a lightweight
 * index of every open PR, with heavy details fetched only for changed PRs.
 * Every network operation is serial and transient failures are retried.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isSingleApprovalCandidate, type ReviewerPolicy } from "./analysis.ts";
import type { Cache, RawPr, RefreshMode } from "./types.ts";

export const CACHE_SCHEMA_VERSION = 2;
export const CACHE_TTL_MS = 10 * 60 * 1000;
export const FULL_RECONCILE_MS = 24 * 60 * 60 * 1000;
const REPO = "openssl/openssl";
const INDEX_PAGE_SIZE = 100;
const BASE_PAGE_SIZE = 50;
const BATCH_SIZE = 10;

export interface ExecResult {
	stdout: string;
	stderr: string;
	code: number;
}

export type ExecFn = (
	command: string,
	args: string[],
	options: { timeout?: number; signal?: AbortSignal },
) => Promise<ExecResult>;

export interface FetchProgress {
	phase: "index" | "base" | "collaboration" | "history";
	fetched: number;
	total: number;
	detail?: string;
}

const REVIEW_FIELDS = `author { login } authorAssociation state submittedAt commit { oid }`;
const COMMENT_FIELDS = `author { login } authorAssociation createdAt`;
const THREAD_FIELDS = `isResolved isOutdated comments(last: 10) { totalCount nodes { ${COMMENT_FIELDS} } }`;

/**
 * Bounded connections: labels and review requests only need enough to expose
 * holds and who else was asked. Candidates whose history is capped are fetched
 * completely by fetchWholeConnection, so a first/last bound never changes a
 * single-approval decision.
 */
const LABELS_FIELDS = `labels(last: 100) { totalCount nodes { name } }`;
const REQUESTS_FIELDS = `reviewRequests(last: 50) {
		totalCount nodes { requestedReviewer { __typename ... on User { login } ... on Team { name } } }
	}`;

const BASE_FIELDS = `
	id number title url isDraft baseRefName reviewDecision updatedAt headRefOid
	author { login }
	${LABELS_FIELDS}
	commits(last: 1) { nodes { commit { oid } } }
	reviews(last: 100) { totalCount nodes { ${REVIEW_FIELDS} } }
	${REQUESTS_FIELDS}`;

const COLLAB_FIELDS = `
	id number
	comments(last: 50) { totalCount nodes { ${COMMENT_FIELDS} } }
	reviewThreads(last: 100) { totalCount nodes { ${THREAD_FIELDS} } }`;

const INDEX_QUERY = `query($cursor: String) {
	repository(owner: "openssl", name: "openssl") {
		pullRequests(states: OPEN, first: ${INDEX_PAGE_SIZE}, after: $cursor, orderBy: {field: CREATED_AT, direction: DESC}) {
			totalCount pageInfo { hasNextPage endCursor }
			nodes { id number updatedAt headRefOid }
		}
	}
}`;

const BASE_QUERY = `query($cursor: String) {
	repository(owner: "openssl", name: "openssl") {
		pullRequests(states: OPEN, first: ${BASE_PAGE_SIZE}, after: $cursor, orderBy: {field: CREATED_AT, direction: DESC}) {
			totalCount pageInfo { hasNextPage endCursor }
			nodes { ${BASE_FIELDS} }
		}
	}
}`;

function nodesQuery(ids: string[], fields: string): string {
	// gh -F passes a JSON array as one string for this query shape, which GitHub
	// rejects as a single global ID. IDs come from GitHub itself; JSON encoding
	// them inline produces the intended [ID!] list without shell interpolation.
	return `query { nodes(ids: ${JSON.stringify(ids)}) { ... on PullRequest { ${fields} } } }`;
}

export function defaultCachePath(): string {
	return path.join(os.homedir(), ".cache", "pi-extension-openssl", "open-prs.json");
}

export function isUsableCache(value: unknown): value is Cache {
	if (!value || typeof value !== "object") return false;
	const cache = value as Partial<Cache>;
	return (
		cache.schemaVersion === CACHE_SCHEMA_VERSION &&
		cache.repo === REPO &&
		cache.complete === true &&
		Array.isArray(cache.prs) &&
		typeof cache.fetchedAt === "string" &&
		Number.isFinite(Date.parse(cache.fetchedAt)) &&
		typeof cache.fullFetchedAt === "string"
	);
}

export function readCache(file = defaultCachePath()): Cache | undefined {
	try {
		const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		return isUsableCache(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/** Atomic, durable-enough replacement: a crash never exposes a partial JSON file. */
export function writeCacheAtomic(file: string, cache: Cache): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	let fd: number | undefined;
	try {
		fd = fs.openSync(temporary, "wx", 0o600);
		fs.writeFileSync(fd, JSON.stringify(cache), "utf8");
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = undefined;
		fs.renameSync(temporary, file);
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
		try {
			fs.unlinkSync(temporary);
		} catch {
			/* already renamed */
		}
	}
}

class GhError extends Error {
	readonly transient: boolean;

	constructor(message: string, transient: boolean) {
		super(message);
		this.transient = transient;
	}
}

function transientText(text: string): boolean {
	return /HTTP 50[234]|secondary rate limit|timed out|ECONNRESET|EOF|something went wrong while executing/i.test(text);
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) throw new Error("aborted");
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", abort);
			resolve();
		}, ms);
		const abort = () => {
			clearTimeout(timer);
			reject(new Error("aborted"));
		};
		signal?.addEventListener("abort", abort, { once: true });
	});
}

async function graphql<T>(
	exec: ExecFn,
	query: string,
	variables: Record<string, string>,
	signal?: AbortSignal,
): Promise<T> {
	const args = ["api", "graphql", "-f", `query=${query}`];
	for (const [name, value] of Object.entries(variables)) args.push("-F", `${name}=${value}`);
	const result = await exec("gh", args, { timeout: 180_000, signal });
	if (result.code !== 0) {
		throw new GhError(result.stderr.trim() || `gh exited ${result.code}`, transientText(result.stderr));
	}
	try {
		const parsed = JSON.parse(result.stdout);
		if (parsed.errors?.length) {
			const message = parsed.errors.map((error: any) => error.message ?? String(error)).join("; ");
			throw new GhError(message, transientText(message));
		}
		if (!parsed.data) throw new Error("GraphQL response has no data");
		return parsed.data as T;
	} catch (error) {
		if (error instanceof GhError) throw error;
		throw new GhError(`invalid GraphQL response: ${error instanceof Error ? error.message : String(error)}`, true);
	}
}

async function retry<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	let lastError: unknown;
	for (let attempt = 0; attempt < 6; attempt++) {
		if (signal?.aborted) throw new Error("aborted");
		try {
			return await operation();
		} catch (error) {
			lastError = error;
			if (!(error instanceof GhError) || !error.transient) throw error;
			await sleep(800 * (attempt + 1), signal);
		}
	}
	throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function checkComplete(numbers: number[], expected: number, phase: string): void {
	const unique = new Set(numbers);
	if (unique.size !== numbers.length || unique.size !== expected) {
		throw new Error(
			`${phase} incomplete: fetched ${numbers.length} PRs, ${unique.size} unique, GitHub reports ${expected}; cache not replaced`,
		);
	}
}

async function fetchOpenIndex(exec: ExecFn, signal?: AbortSignal, onProgress?: (p: FetchProgress) => void) {
	const entries: { id: string; number: number; updatedAt: string; headRefOid: string }[] = [];
	let cursor: string | undefined;
	let expected = 0;
	for (;;) {
		const data = await retry<any>(() => graphql(exec, INDEX_QUERY, { cursor: cursor ?? "" }, signal), signal);
		const page = data.repository.pullRequests;
		entries.push(...page.nodes);
		expected = page.totalCount;
		onProgress?.({ phase: "index", fetched: entries.length, total: expected });
		if (!page.pageInfo.hasNextPage) break;
		cursor = page.pageInfo.endCursor;
	}
	checkComplete(entries.map((entry) => entry.number), expected, "open-PR index");
	return { entries, expected };
}

async function fetchBaseAll(exec: ExecFn, signal?: AbortSignal, onProgress?: (p: FetchProgress) => void) {
	const prs: RawPr[] = [];
	let cursor: string | undefined;
	let expected = 0;
	for (;;) {
		const data = await retry<any>(() => graphql(exec, BASE_QUERY, { cursor: cursor ?? "" }, signal), signal);
		const page = data.repository.pullRequests;
		prs.push(...page.nodes);
		expected = page.totalCount;
		onProgress?.({ phase: "base", fetched: prs.length, total: expected });
		if (!page.pageInfo.hasNextPage) break;
		cursor = page.pageInfo.endCursor;
	}
	// totalCount is a moving target while a long scan runs. Only assert page
	// integrity here; fetchFullCache reconciles against a fresh open-PR index.
	checkComplete(prs.map((pr) => pr.number), prs.length, "full PR page assembly");
	return prs;
}

async function fetchNodeBatch(
	exec: ExecFn,
	ids: string[],
	collaboration: boolean,
	signal?: AbortSignal,
): Promise<any[]> {
	if (!ids.length) return [];
	const data = await retry<any>(
		() => graphql(exec, nodesQuery(ids, collaboration ? COLLAB_FIELDS : BASE_FIELDS), {}, signal),
		signal,
	);
	const nodes = (data.nodes ?? []).filter(Boolean);
	if (nodes.length !== ids.length) {
		throw new Error(`GitHub returned ${nodes.length}/${ids.length} requested PR nodes; cache not replaced`);
	}
	return nodes;
}

async function fetchNodeBatches(
	exec: ExecFn,
	ids: string[],
	collaboration: boolean,
	signal?: AbortSignal,
	onProgress?: (p: FetchProgress) => void,
): Promise<Map<string, any>> {
	const result = new Map<string, any>();
	for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
		const batch = ids.slice(offset, offset + BATCH_SIZE);
		const nodes = await fetchNodeBatch(exec, batch, collaboration, signal);
		for (const node of nodes) result.set(node.id, node);
		onProgress?.({
			phase: collaboration ? "collaboration" : "base",
			fetched: Math.min(offset + BATCH_SIZE, ids.length),
			total: ids.length,
			detail: `${ids.length} changed/candidate PRs`,
		});
	}
	return result;
}

const CONNECTIONS = {
	reviews: REVIEW_FIELDS,
	comments: COMMENT_FIELDS,
	reviewThreads: THREAD_FIELDS,
} as const;

type ConnectionName = keyof typeof CONNECTIONS;

/** Fetch a capped connection from the beginning, only for a candidate that needs it. */
async function fetchWholeConnection(exec: ExecFn, id: string, name: ConnectionName, signal?: AbortSignal) {
	const nodes: any[] = [];
	let cursor: string | undefined;
	let totalCount = 0;
	for (;;) {
		const field = `${name}(first: 100, after: $cursor) {
			totalCount pageInfo { hasNextPage endCursor } nodes { ${CONNECTIONS[name]} }
		}`;
		const query = `query($id: ID!, $cursor: String) {
			node(id: $id) { ... on PullRequest { ${field} } }
		}`;
		const data = await retry<any>(() => graphql(exec, query, { id, cursor: cursor ?? "" }, signal), signal);
		const connection = data.node?.[name];
		if (!connection) throw new Error(`cannot fetch complete ${name} history for ${id}`);
		nodes.push(...connection.nodes);
		totalCount = connection.totalCount;
		if (!connection.pageInfo.hasNextPage) break;
		cursor = connection.pageInfo.endCursor;
	}
	if (nodes.length !== totalCount) {
		throw new Error(`${name} history for ${id} is incomplete (${nodes.length}/${totalCount}); cache not replaced`);
	}
	return { totalCount, nodes };
}

async function completeCandidateHistories(
	exec: ExecFn,
	prs: RawPr[],
	policy: ReviewerPolicy,
	signal?: AbortSignal,
	onProgress?: (p: FetchProgress) => void,
): Promise<void> {
	const capped = prs.filter(
		(pr) =>
			isSingleApprovalCandidate(pr, policy) &&
			((pr.reviews.totalCount ?? 0) > pr.reviews.nodes.length ||
				(pr.comments && (pr.comments.totalCount ?? 0) > pr.comments.nodes.length) ||
				(pr.reviewThreads && (pr.reviewThreads.totalCount ?? 0) > pr.reviewThreads.nodes.length)),
	);
	let done = 0;
	for (const pr of capped) {
		if ((pr.reviews.totalCount ?? 0) > pr.reviews.nodes.length) {
			pr.reviews = await fetchWholeConnection(exec, pr.id, "reviews", signal);
		}
		if (pr.comments && (pr.comments.totalCount ?? 0) > pr.comments.nodes.length) {
			pr.comments = await fetchWholeConnection(exec, pr.id, "comments", signal);
		}
		if (pr.reviewThreads && (pr.reviewThreads.totalCount ?? 0) > pr.reviewThreads.nodes.length) {
			pr.reviewThreads = await fetchWholeConnection(exec, pr.id, "reviewThreads", signal);
		}
		onProgress?.({ phase: "history", fetched: ++done, total: capped.length, detail: `#${pr.number}` });
	}
}

async function fetchCandidateCollaboration(
	exec: ExecFn,
	prs: RawPr[],
	policy: ReviewerPolicy,
	signal?: AbortSignal,
	onProgress?: (p: FetchProgress) => void,
): Promise<void> {
	const candidates = prs.filter((pr) => isSingleApprovalCandidate(pr, policy));
	const details = await fetchNodeBatches(
		exec,
		candidates.map((pr) => pr.id),
		true,
		signal,
		onProgress,
	);
	for (const pr of candidates) {
		const detail = details.get(pr.id);
		if (!detail) throw new Error(`missing collaboration data for #${pr.number}; cache not replaced`);
		pr.comments = detail.comments;
		pr.reviewThreads = detail.reviewThreads;
	}
	await completeCandidateHistories(exec, candidates, policy, signal, onProgress);
}

export async function fetchFullCache(
	exec: ExecFn,
	policy: ReviewerPolicy,
	signal?: AbortSignal,
	onProgress?: (p: FetchProgress) => void,
): Promise<Cache> {
	const scanned = await fetchBaseAll(exec, signal, onProgress);
	// Reconcile with a fresh, cheap open-PR index. PRs can open, close, or update
	// during a multi-minute scan; comparing with the initial totalCount would
	// either reject a valid scan or silently preserve a closed PR.
	const index = await fetchOpenIndex(exec, signal, onProgress);
	const scannedById = new Map(scanned.map((pr) => [pr.id, pr]));
	const refreshIds = index.entries
		.filter((entry) => {
			const pr = scannedById.get(entry.id);
			return !pr || pr.updatedAt !== entry.updatedAt || pr.headRefOid !== entry.headRefOid;
		})
		.map((entry) => entry.id);
	const refreshed = await fetchNodeBatches(exec, refreshIds, false, signal, onProgress);
	const byId = new Map(scannedById);
	for (const [id, pr] of refreshed) byId.set(id, pr);
	const prs = index.entries.map((entry) => {
		const pr = byId.get(entry.id);
		if (!pr) throw new Error(`PR #${entry.number} disappeared during reconciliation; cache not replaced`);
		return pr;
	});
	checkComplete(prs.map((pr) => pr.number), index.expected, "full PR reconciliation");
	await fetchCandidateCollaboration(exec, prs, policy, signal, onProgress);
	const now = new Date().toISOString();
	return {
		schemaVersion: CACHE_SCHEMA_VERSION,
		repo: REPO,
		fetchedAt: now,
		fullFetchedAt: now,
		pages: Math.ceil(prs.length / BASE_PAGE_SIZE),
		complete: true,
		prs,
	};
}

export async function fetchIncrementalCache(
	exec: ExecFn,
	policy: ReviewerPolicy,
	existing: Cache,
	signal?: AbortSignal,
	onProgress?: (p: FetchProgress) => void,
): Promise<Cache> {
	const index = await fetchOpenIndex(exec, signal, onProgress);
	const oldByNumber = new Map(existing.prs.map((pr) => [pr.number, pr]));
	const changedIds = index.entries
		.filter((entry) => {
			const old = oldByNumber.get(entry.number);
			return !old || old.updatedAt !== entry.updatedAt || old.headRefOid !== entry.headRefOid;
		})
		.map((entry) => entry.id);
	const changed = await fetchNodeBatches(exec, changedIds, false, signal, onProgress);
	const prs = index.entries.map((entry) => {
		const fresh = changed.get(entry.id);
		if (fresh) return fresh as RawPr;
		const old = oldByNumber.get(entry.number);
		if (!old) throw new Error(`missing cached PR #${entry.number}; cache not replaced`);
		return old;
	});
	checkComplete(prs.map((pr) => pr.number), index.expected, "incremental PR fetch");
	// Only changed candidates need fresh collaboration data. Unchanged candidates
	// retain their cached comments and threads.
	const changedPrs = prs.filter((pr) => changed.has(pr.id));
	await fetchCandidateCollaboration(exec, changedPrs, policy, signal, onProgress);
	return {
		schemaVersion: CACHE_SCHEMA_VERSION,
		repo: REPO,
		fetchedAt: new Date().toISOString(),
		fullFetchedAt: existing.fullFetchedAt,
		pages: Math.ceil(index.expected / INDEX_PAGE_SIZE),
		complete: true,
		prs,
	};
}

export async function refreshCache(
	exec: ExecFn,
	policy: ReviewerPolicy,
	mode: RefreshMode,
	existing: Cache | undefined,
	signal?: AbortSignal,
	onProgress?: (p: FetchProgress) => void,
): Promise<Cache> {
	if (mode === "never") {
		if (!existing) throw new Error("no current-schema cache; run --refresh=full first");
		return existing;
	}
	const age = existing ? Date.now() - Date.parse(existing.fetchedAt) : Infinity;
	if (mode === "auto" && existing && age < CACHE_TTL_MS) return existing;
	const fullAge = existing ? Date.now() - Date.parse(existing.fullFetchedAt) : Infinity;
	if (mode === "full" || !existing || (mode === "auto" && fullAge >= FULL_RECONCILE_MS)) {
		return fetchFullCache(exec, policy, signal, onProgress);
	}
	return fetchIncrementalCache(exec, policy, existing, signal, onProgress);
}
