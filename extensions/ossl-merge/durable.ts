/**
 * Durable session-entry helpers. No pi runtime imports, so this is testable.
 *
 * Reports and JSON payloads are stored with `pi.appendEntry()`, which keeps them
 * out of LLM context and survives restarts, compaction and branch switches.
 * Everything here is pure: it decides what a restored branch means and how to
 * phrase provenance, but never touches the network or the file cache.
 */

import type { Analysis, RefreshMode } from "./types.ts";

export const REPORT_ENTRY = "openssl-pr-report";
export const JSON_ENTRY = "openssl-pr-analysis-json";
export const MERGE_ENTRY = "openssl-pr-merge-report";

/** Provenance recorded next to every durable entry, so a restored report never looks fresh. */
export interface RunMeta {
	fetchedAt: string;
	/** Which refresh actually ran. "never" means no network check happened at all. */
	effectiveMode: RefreshMode;
	cacheAgeMs: number;
	rosterFetchedAt: string;
}

/** What a restored session can reconstruct without touching the network. */
export interface RestoredRun {
	meta: RunMeta;
	/** The exact JSON payload a --json run wrote, in the same shape as the file. */
	payload?: unknown;
	/** The analysis a report run rendered, when that was the newest entry. */
	analysis?: Analysis;
	savedAt: string;
}

/** Human-readable age, coarse enough that it never lies about precision. */
export function ageText(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "unknown age";
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m old`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h old`;
	return `${Math.floor(hours / 24)}d old`;
}

/**
 * One dim line. `refresh=never` is the case that matters: it means the numbers
 * came from the file cache with no network check, so a reader knows to re-run
 * before acting on them.
 */
export function provenanceLine(meta: RunMeta): string {
	return (
		`cache ${ageText(meta.cacheAgeMs)} (fetched ${meta.fetchedAt}), refresh=${meta.effectiveMode}, ` +
		`committers as of ${meta.rosterFetchedAt}`
	);
}

/**
 * Resolve the mode a run actually took. `auto` never fetched when the cache was
 * fresh, so reporting it as `auto` would hide whether the network was touched;
 * report `never` instead.
 */
export function effectiveMode(mode: RefreshMode, cache: { fetchedAt: string }, ttlMs: number, now = Date.now()): RefreshMode {
	if (mode !== "auto") return mode;
	return now - Date.parse(cache.fetchedAt) < ttlMs ? "never" : "incremental";
}

export function buildMeta(
	cache: { fetchedAt: string },
	mode: RefreshMode,
	roster: { fetchedAt: string },
	ttlMs: number,
	now = Date.now(),
): RunMeta {
	return {
		fetchedAt: cache.fetchedAt,
		effectiveMode: effectiveMode(mode, cache, ttlMs, now),
		cacheAgeMs: now - Date.parse(cache.fetchedAt),
		rosterFetchedAt: roster.fetchedAt,
	};
}

/**
 * Pick the newest durable run off a branch.
 *
 * Takes branch entries, never the full entry list: abandoned branches are
 * alternative histories, and a report from one must not resurrect as "latest".
 * Both entry types carry provenance, and a `--json` run is the more complete
 * record, so the newest `savedAt` wins regardless of type. Entries without
 * `meta` are ignored, which keeps pre-provenance reports readable but out of
 * the restore path.
 */
export function newestRestoredRun(branch: readonly any[]): RestoredRun | undefined {
	let best: RestoredRun | undefined;
	let bestSaved = -Infinity;
	for (const entry of branch) {
		if (!entry || entry.type !== "custom") continue;
		if (
			entry.customType !== REPORT_ENTRY &&
			entry.customType !== JSON_ENTRY &&
			entry.customType !== MERGE_ENTRY
		)
			continue;
		const data = entry.data as
			| { analysis?: Analysis; payload?: unknown; meta?: RunMeta; savedAt?: string }
			| undefined;
		if (!data?.meta) continue;
		const savedAt = data.savedAt ?? data.meta.fetchedAt;
		const saved = Date.parse(savedAt);
		if (!(saved >= bestSaved)) continue;
		bestSaved = saved;
		best = { meta: data.meta, payload: data.payload, analysis: data.analysis, savedAt };
	}
	return best;
}
