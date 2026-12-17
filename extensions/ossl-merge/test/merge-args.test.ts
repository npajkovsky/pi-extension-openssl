import assert from "node:assert/strict";
import test from "node:test";
import { parseMergeArgs, MERGE_USAGE } from "../merge-args.ts";

test("defaults are cached, non-draft and ready-only", () => {
	const args = parseMergeArgs("");
	assert.equal(args.refresh, "auto");
	assert.equal(args.includeDrafts, false);
	assert.equal(args.blocked, false);
	assert.equal(args.json, false);
	assert.equal(args.only, undefined);
});

test("refresh modes and aliases parse", () => {
	assert.equal(parseMergeArgs("--refresh").refresh, "incremental");
	assert.equal(parseMergeArgs("--refresh=full").refresh, "full");
	assert.equal(parseMergeArgs("--full").refresh, "full");
	assert.equal(parseMergeArgs("--no-fetch").refresh, "never");
});

test("filters, drafts and JSON output parse", () => {
	const args = parseMergeArgs("--drafts --blocked --branch=openssl-3.5 --approver esyr --json /tmp/m.json");
	assert.equal(args.includeDrafts, true);
	assert.equal(args.blocked, true);
	assert.equal(args.branch, "openssl-3.5");
	assert.equal(args.approver, "esyr");
	assert.equal(args.jsonPath, "/tmp/m.json");
});

test("--blocked and --ready are mutually exclusive", () => {
	assert.equal(parseMergeArgs("--blocked").blocked, true);
	assert.equal(parseMergeArgs("--ready").only, "ready");
	assert.throws(() => parseMergeArgs("--blocked --ready"), /mutually exclusive/);
	assert.throws(() => parseMergeArgs("--ready --blocked"), /mutually exclusive/);
});

test("unknown arguments, missing values and bad enums are rejected", () => {
	assert.throws(() => parseMergeArgs("--bogus"), /unknown argument/);
	assert.throws(() => parseMergeArgs("--branch --drafts"), /requires a value/);
	assert.throws(() => parseMergeArgs("--refresh=sometimes"), /expected auto\|never\|incremental\|full/);
});

test("usage names the authority for the ready rule", () => {
	// The rule has to point at CONTRIBUTING.md, not at GitHub's merge state.
	assert.match(MERGE_USAGE, /CONTRIBUTING\.md/);
	assert.match(MERGE_USAGE, /mergeStateStatus is NOT used/);
	assert.match(MERGE_USAGE, /approval: ready to merge/);
});
