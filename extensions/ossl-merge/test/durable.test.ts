import assert from "node:assert/strict";
import test from "node:test";
import {
	JSON_ENTRY,
	REPORT_ENTRY,
	ageText,
	buildMeta,
	effectiveMode,
	newestRestoredRun,
	provenanceLine,
} from "../durable.ts";

const TTL = 10 * 60 * 1000;
const NOW = Date.parse("2026-01-01T12:00:00Z");

function cacheAt(iso: string) {
	return { fetchedAt: iso };
}

test("age text is coarse and never claims false precision", () => {
	assert.equal(ageText(0), "just now");
	assert.equal(ageText(59_999), "just now");
	assert.equal(ageText(60_000), "1m old");
	assert.equal(ageText(59 * 60_000 + 59_999), "59m old");
	assert.equal(ageText(60 * 60_000), "1h old");
	assert.equal(ageText(23 * 3_600_000 + 59 * 60_000), "23h old");
	assert.equal(ageText(24 * 3_600_000), "1d old");
});

test("age text handles unknown and negative ages without throwing", () => {
	assert.equal(ageText(Number.NaN), "unknown age");
	assert.equal(ageText(Infinity), "unknown age");
	assert.equal(ageText(-1), "unknown age");
});

test("a fresh auto cache reports refresh=never, because no network check happened", () => {
	assert.equal(effectiveMode("auto", cacheAt("2026-01-01T11:55:00Z"), TTL, NOW), "never");
});

test("a cache exactly at the TTL boundary is stale, matching ensureCache", () => {
	// ensureCache uses `<`, so a cache at exactly TTL is refreshed, not reused.
	assert.equal(effectiveMode("auto", cacheAt("2026-01-01T11:50:00Z"), TTL, NOW), "incremental");
});

test("a stale auto cache reports incremental, not auto", () => {
	assert.equal(effectiveMode("auto", cacheAt("2026-01-01T11:00:00Z"), TTL, NOW), "incremental");
});

test("explicit modes are reported verbatim", () => {
	for (const mode of ["never", "incremental", "full"] as const) {
		assert.equal(effectiveMode(mode, cacheAt("2026-01-01T11:59:00Z"), TTL, NOW), mode);
	}
});

test("buildMeta carries cache age and roster provenance", () => {
	const meta = buildMeta(cacheAt("2026-01-01T11:55:00Z"), "auto", { fetchedAt: "2026-01-01T10:00:00Z" }, TTL, NOW);
	assert.equal(meta.fetchedAt, "2026-01-01T11:55:00Z");
	assert.equal(meta.effectiveMode, "never");
	assert.equal(meta.cacheAgeMs, 5 * 60_000);
	assert.equal(meta.rosterFetchedAt, "2026-01-01T10:00:00Z");
});

test("provenance line states age, mode and roster freshness on one line", () => {
	const line = provenanceLine({
		fetchedAt: "2026-01-01T11:50:00Z",
		effectiveMode: "never",
		cacheAgeMs: 10 * 60_000,
		rosterFetchedAt: "2026-01-01T10:00:00Z",
	});
	assert.match(line, /^cache 10m old \(fetched 2026-01-01T11:50:00Z\), refresh=never, committers as of 2026-01-01T10:00:00Z$/);
	assert.equal(line.includes("\n"), false, "must stay a single rendered line");
});

test("restore picks the newest entry across both entry types", () => {
	const meta = { fetchedAt: "x", effectiveMode: "never" as const, cacheAgeMs: 0, rosterFetchedAt: "y" };
	const branch = [
		{ type: "custom", customType: REPORT_ENTRY, data: { meta, savedAt: "2026-01-01T10:00:00Z" } },
		{ type: "custom", customType: JSON_ENTRY, data: { meta, savedAt: "2026-01-01T11:00:00Z" } },
		{ type: "custom", customType: REPORT_ENTRY, data: { meta, savedAt: "2026-01-01T09:00:00Z" } },
	];
	const restored = newestRestoredRun(branch);
	assert.equal(restored?.savedAt, "2026-01-01T11:00:00Z");
});

test("entries without provenance are ignored rather than guessed at", () => {
	const branch = [
		{ type: "custom", customType: REPORT_ENTRY, data: { preview: "old pre-meta report" } },
		{ type: "custom", customType: REPORT_ENTRY, data: undefined },
	];
	assert.equal(newestRestoredRun(branch), undefined);
});

test("unrelated custom entries and non-custom entries are ignored", () => {
	const meta = { fetchedAt: "x", effectiveMode: "never" as const, cacheAgeMs: 0, rosterFetchedAt: "y" };
	const branch = [
		{ type: "custom", customType: "some-other-card", data: { meta, savedAt: "2026-01-01T11:00:00Z" } },
		{ type: "message", customType: REPORT_ENTRY, data: { meta, savedAt: "2026-01-01T11:00:00Z" } },
		{ type: "custom", customType: REPORT_ENTRY, data: { meta, savedAt: "2026-01-01T09:00:00Z" } },
	];
	assert.equal(newestRestoredRun(branch)?.savedAt, "2026-01-01T09:00:00Z");
});

test("an empty branch has no restored run", () => {
	assert.equal(newestRestoredRun([]), undefined);
});

test("a restored --json run carries its payload, so counts survive a restart", () => {
	const meta = { fetchedAt: "x", effectiveMode: "never" as const, cacheAgeMs: 0, rosterFetchedAt: "y" };
	const payload = { fetchedAt: "x", total: 2, rows: [{ number: 1 }, { number: 2 }] };
	const branch = [{ type: "custom", customType: JSON_ENTRY, data: { meta, payload, savedAt: "2026-01-01T11:00:00Z" } }];
	const restored = newestRestoredRun(branch);
	assert.deepEqual(restored?.payload, payload);
	assert.equal(restored?.analysis, undefined);
});
