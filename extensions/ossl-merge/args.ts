/** Strict command-line parsing for /ossl-gh-single-approval. */

import type { RefreshMode, SortMode, StatusFilter } from "./types.ts";

export interface CommandArgs {
	refresh: RefreshMode;
	json: boolean;
	jsonPath?: string;
	jsonFromSession: boolean;
	counts: boolean;
	includeDrafts: boolean;
	branch?: string;
	status: StatusFilter;
	sort: SortMode;
	approver?: string;
	mine: boolean;
	uncommented: boolean;
	help: boolean;
}

const FLAGS = new Set([
	"--refresh",
	"--json",
	"--json-from-session",
	"--all",
	"--counts",
	"--drafts",
	"--branch",
	"--status",
	"--sort",
	"--approver",
	"--mine",
	"--uncommented",
	"--no-fetch",
	"--full",
	"--help",
	"-h",
]);

function takeValue(flag: string, inline: string | undefined, tokens: string[], index: { value: number }): string {
	if (inline !== undefined) {
		if (!inline) throw new Error(`${flag} requires a value`);
		return inline;
	}
	const value = tokens[++index.value];
	if (!value || FLAGS.has(value) || value.startsWith("--")) throw new Error(`${flag} requires a value`);
	return value;
}

function enumValue<T extends string>(flag: string, value: string, allowed: readonly T[]): T {
	if (!allowed.includes(value as T)) throw new Error(`${flag}: expected ${allowed.join("|")}, got ${JSON.stringify(value)}`);
	return value as T;
}

export function parseCommandArgs(raw: string): CommandArgs {
	const out: CommandArgs = {
		refresh: "auto",
		json: false,
		jsonFromSession: false,
		counts: false,
		includeDrafts: false,
		status: "all",
		sort: "oldest",
		mine: false,
		uncommented: false,
		help: false,
	};
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	const index = { value: 0 };
	for (; index.value < tokens.length; index.value++) {
		const token = tokens[index.value];
		const eq = token.indexOf("=");
		const flag = eq >= 0 ? token.slice(0, eq) : token;
		const inline = eq >= 0 ? token.slice(eq + 1) : undefined;
		if (!FLAGS.has(flag)) throw new Error(`unknown argument ${JSON.stringify(token)}; use --help`);

		switch (flag) {
			case "--help":
			case "-h":
				out.help = true;
				break;
			case "--all":
			case "--counts":
				out.counts = true;
				break;
			case "--drafts":
				out.includeDrafts = true;
				break;
			case "--mine":
				out.mine = true;
				break;
			case "--uncommented":
				out.uncommented = true;
				break;
			case "--no-fetch":
				out.refresh = "never";
				break;
			case "--full":
				out.refresh = "full";
				break;
			case "--refresh": {
				// Bare --refresh means incremental. Values are normally passed as
				// --refresh=full so an optional value never consumes another flag.
				if (inline !== undefined) {
					out.refresh = enumValue(flag, inline, ["auto", "never", "incremental", "full"] as const);
				} else {
					out.refresh = "incremental";
				}
				break;
			}
			case "--branch":
				out.branch = takeValue(flag, inline, tokens, index);
				break;
			case "--approver":
				out.approver = takeValue(flag, inline, tokens, index);
				break;
			case "--status": {
				const value = takeValue(flag, inline, tokens, index);
				// "ready" remains as a backwards-compatible alias, but the UI never
				// claims merge readiness from this heuristic.
				out.status = value === "ready" ? "clear" : enumValue(flag, value, ["all", "clear", "waiting"] as const);
				break;
			}
			case "--sort":
				out.sort = enumValue(flag, takeValue(flag, inline, tokens, index), ["oldest", "newest", "updated", "approver"] as const);
				break;
			case "--json-from-session":
				// Dump the newest durable JSON entry from this session branch instead of
				// fetching. Implies --json, so it can be a one-word answer after a restart.
				out.json = true;
				out.jsonFromSession = true;
				break;
			case "--json": {
				out.json = true;
				if (inline !== undefined) {
					if (!inline) throw new Error("--json= requires a path");
					out.jsonPath = inline;
				} else if (tokens[index.value + 1] && !tokens[index.value + 1].startsWith("-")) {
					out.jsonPath = tokens[++index.value];
				}
				break;
			}
		}
	}
	// Mutually exclusive by construction: one asks for rows with comments, the
	// other for rows without. Accepting both would silently yield nothing.
	if (out.mine && out.uncommented) {
		throw new Error("--mine and --uncommented are mutually exclusive");
	}
	return out;
}

export const USAGE = [
	"/ossl-gh-single-approval [options]",
	"",
	"  (no flags)              use a fresh cache; incrementally refresh a stale cache",
	"  --refresh[=MODE]        bare: incremental; MODE: auto|never|incremental|full",
	"  --no-fetch              cache only; fail if no current-schema cache exists",
	"  --full                  full reconciliation of every open PR",
	"  --status all|clear|waiting",
	"                          clear = no outstanding feedback, NOT merge-ready",
	"  --sort oldest|newest|updated|approver",
	"  --branch B              only PRs based on branch B",
	"  --approver LOGIN        only PRs approved by LOGIN",
	"  --mine                  only PRs you (the authenticated gh user) already commented on",
	"  --uncommented           only PRs you have not commented on yet",
	"  --drafts                include draft PRs",
	"  --counts, --all         approval counts for every PR instead of only single-approval PRs",
	"  --json [PATH]           full JSON; stdout in print mode, otherwise a temp file or PATH",
	"  --json-from-session     print the newest durable JSON saved in this session; no fetch",
	"",
	"Approvals use each eligible reviewer's latest DECISION. Comments and pending reviews do not",
	"cancel approvals. Waiting means unresolved threads or unanswered committer feedback.",
	"Incremental refresh reuses unchanged PRs; full refresh is periodic or explicitly requested.",
].join("\n");
