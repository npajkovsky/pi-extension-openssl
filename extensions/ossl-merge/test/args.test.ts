import assert from "node:assert/strict";
import test from "node:test";
import { parseCommandArgs } from "../args.ts";

test("defaults are cached, non-draft and oldest-first", () => {
	const args = parseCommandArgs("");
	assert.equal(args.refresh, "auto");
	assert.equal(args.includeDrafts, false);
	assert.equal(args.status, "all");
	assert.equal(args.sort, "oldest");
});

test("refresh modes and aliases parse", () => {
	assert.equal(parseCommandArgs("--refresh").refresh, "incremental");
	assert.equal(parseCommandArgs("--refresh=full").refresh, "full");
	assert.equal(parseCommandArgs("--full").refresh, "full");
	assert.equal(parseCommandArgs("--no-fetch").refresh, "never");
});

test("filters, counts, drafts and JSON output parse", () => {
	const args = parseCommandArgs(
		"--drafts --counts --branch=openssl-4.0 --approver esyr --status waiting --sort=updated --json /tmp/prs.json",
	);
	assert.equal(args.includeDrafts, true);
	assert.equal(args.counts, true);
	assert.equal(args.branch, "openssl-4.0");
	assert.equal(args.approver, "esyr");
	assert.equal(args.status, "waiting");
	assert.equal(args.sort, "updated");
	assert.equal(args.jsonPath, "/tmp/prs.json");
});

test("ready is accepted only as an alias for the non-merge-readiness clear filter", () => {
	assert.equal(parseCommandArgs("--status ready").status, "clear");
});

test("reports are never truncated, so --limit no longer exists", () => {
	// Truncation was the only thing --limit controlled; accepting it again would
	// silently imply the output can still be cut short.
	assert.throws(() => parseCommandArgs("--limit 5"), /unknown argument/);
});

test("unknown arguments, missing values and invalid enums are rejected", () => {
	assert.throws(() => parseCommandArgs("--bogus"), /unknown argument/);
	assert.throws(() => parseCommandArgs("--branch --drafts"), /requires a value/);
	assert.throws(() => parseCommandArgs("--status maybe"), /expected all\|clear\|waiting/);
	assert.throws(() => parseCommandArgs("--refresh=sometimes"), /expected auto\|never\|incremental\|full/);
});

test("--json-from-session implies --json and takes no value", () => {
	const args = parseCommandArgs("--json-from-session");
	assert.equal(args.json, true);
	assert.equal(args.jsonFromSession, true);
	assert.equal(args.jsonPath, undefined);
});

test("--json and --json-from-session stay distinguishable", () => {
	assert.equal(parseCommandArgs("--json").jsonFromSession, false);
	assert.equal(parseCommandArgs("--json-from-session").jsonPath, undefined);
});

test("--mine and --uncommented parse and are mutually exclusive", () => {
	assert.equal(parseCommandArgs("--mine").mine, true);
	assert.equal(parseCommandArgs("--uncommented").uncommented, true);
	assert.equal(parseCommandArgs("").mine, false);
	assert.equal(parseCommandArgs("").uncommented, false);
	// Asking for both would silently yield nothing, so it is an error.
	assert.throws(() => parseCommandArgs("--mine --uncommented"), /mutually exclusive/);
	assert.throws(() => parseCommandArgs("--uncommented --mine"), /mutually exclusive/);
});
