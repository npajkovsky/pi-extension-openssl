/** Strict command-line parsing for /ossl-ready-to-merge. */

import type { RefreshMode } from "./types.ts";

export interface MergeCommandArgs {
	refresh: RefreshMode;
	json: boolean;
	jsonPath?: string;
	includeDrafts: boolean;
	branch?: string;
	/** Show the blocked table as well as the ready one. */
	blocked: boolean;
	/** Only the ready set (default) or only the blocked set. */
	only?: "ready" | "blocked";
	approver?: string;
	help: boolean;
}

const FLAGS = new Set([
	"--refresh",
	"--json",
	"--drafts",
	"--branch",
	"--blocked",
	"--ready",
	"--approver",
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

export function parseMergeArgs(raw: string): MergeCommandArgs {
	const out: MergeCommandArgs = {
		refresh: "auto",
		json: false,
		includeDrafts: false,
		blocked: false,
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
			case "--drafts":
				out.includeDrafts = true;
				break;
			case "--blocked":
				out.blocked = true;
				break;
			case "--ready":
				out.only = "ready";
				break;
			case "--no-fetch":
				out.refresh = "never";
				break;
			case "--full":
				out.refresh = "full";
				break;
			case "--refresh": {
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
	// `--blocked` widens the report to include blocked rows; `--ready` narrows it back.
	// Asking for both only makes sense as "show everything", which --blocked already does.
	if (out.blocked && out.only === "ready") {
		throw new Error("--blocked and --ready are mutually exclusive");
	}
	return out;
}

export const MERGE_USAGE = [
	"/ossl-ready-to-merge [options]",
	"",
	"  (no flags)              PRs that satisfy every merge rule; incrementally refresh a stale cache",
	"  --refresh[=MODE]        bare: incremental; MODE: auto|never|incremental|full",
	"  --no-fetch              cache only; fail if no current-schema cache exists",
	"  --full                  full reconciliation of every open PR",
	"  --blocked               also list blocked PRs and why each is blocked",
	"  --ready                 only the ready set (the default)",
	"  --branch B              only PRs based on branch B",
	"  --approver LOGIN        only PRs approved by LOGIN",
	"  --drafts                include draft PRs (never ready)",
	"  --json [PATH]           full JSON; stdout in print mode, otherwise a temp file or PATH",
	"",
	"ready = the 'approval: ready to merge' label, no 'hold:' label, no standing change",
	"request, at least two committer approvals, not a draft and not conflicting.",
	"GitHub's mergeStateStatus is NOT used: this repo has no branch protection, so it does",
	"not encode the approval process. See CONTRIBUTING.md, 'The review process'.",
].join("\n");
