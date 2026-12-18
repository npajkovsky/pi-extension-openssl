/**
 * OpenSSL single-approval PRs.
 *
 * Two phases: a validated GitHub cache, then pure local analysis. Full refreshes
 * are deliberately serial; incremental refreshes fetch heavy details only for
 * PRs whose updatedAt/head changed. See cache.ts and analysis.ts for the rules.
 * Read-only: never approves, merges, pushes or comments on GitHub.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text, getCapabilities } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { analyse, approvalState, linkifyPrNumbers, report, type ReviewerPolicy } from "./analysis.ts";
import {
	COMMITTERS_TTL_MS,
	COMMIT_GROUP,
	OSSLP_TOOL_NAMES,
	committerSet,
	committersCachePath,
	defaultAgentDir,
	errorMessage,
	fetchRosterOverHttp,
	fetchRosterOverStdio,
	mcpResultText,
	osslpTransport,
	osslpUnavailableMessage,
	parseGroupMembersPayload,
	isUsableViewer,
	parseViewerLogin,
	readCommitterRoster,
	readViewer,
	resolveOsslpReachability,
	VIEWER_TTL_MS,
	viewerCachePath,
	writeCommitterRosterAtomic,
	writeViewerAtomic,
	type CommitterRoster,
} from "./committers.ts";
import { parseCommandArgs, USAGE, type CommandArgs } from "./args.ts";
import { parseMergeArgs, MERGE_USAGE, type MergeCommandArgs } from "./merge-args.ts";
import { analyseMerge, mergeReport, type MergeAnalysis, type MergeFilter } from "./merge.ts";
import {
	JSON_ENTRY,
	MERGE_ENTRY,
	REPORT_ENTRY,
	ageText,
	buildMeta as buildRunMeta,
	newestRestoredRun,
	provenanceLine,
	type RestoredRun,
	type RunMeta,
} from "./durable.ts";
import {
	CACHE_TTL_MS,
	defaultCachePath,
	readCache,
	refreshCache,
	writeCacheAtomic,
	type ExecFn,
	type FetchProgress,
} from "./cache.ts";
import type { Analysis, Cache, RawPr, RefreshMode, SortMode, StatusFilter } from "./types.ts";

/** Calls another tool through ctx.executeTool(); absent in command contexts. */
type ToolCaller = (
	name: string,
	args: unknown,
	options?: { signal?: AbortSignal },
) => Promise<{ result: { content?: { type: string; text?: string }[] }; isError: boolean }>;

const RefreshSchema = Type.Union([
	Type.Literal("auto"),
	Type.Literal("never"),
	Type.Literal("incremental"),
	Type.Literal("full"),
]);
const StatusSchema = Type.Union([Type.Literal("all"), Type.Literal("clear"), Type.Literal("waiting")]);
const SortSchema = Type.Union([
	Type.Literal("oldest"),
	Type.Literal("newest"),
	Type.Literal("updated"),
	Type.Literal("approver"),
]);

const MergeParams = Type.Object({
	refresh: Type.Optional(RefreshSchema),
	drafts: Type.Optional(Type.Boolean({ description: "Include draft PRs (never ready)." })),
	branch: Type.Optional(Type.String({ description: "Only this base branch, e.g. master or openssl-3.5." })),
	blocked: Type.Optional(Type.Boolean({ description: "List blocked PRs and why, instead of only the ready set." })),
	approver: Type.Optional(Type.String({ description: "Only PRs approved by this GitHub login." })),
});

const Params = Type.Object({
	refresh: Type.Optional(RefreshSchema),
	drafts: Type.Optional(Type.Boolean({ description: "Include draft PRs." })),
	branch: Type.Optional(Type.String({ description: "Only this base branch, e.g. master or openssl-3.5." })),
	status: Type.Optional(StatusSchema),
	sort: Type.Optional(SortSchema),
	approver: Type.Optional(Type.String({ description: "Only PRs whose standing approver is this GitHub login." })),
	viewer: Type.Optional(
		Type.String({ description: "GitHub login to report 'already commented' status for, e.g. the current user." }),
	),
	mine: Type.Optional(Type.Boolean({ description: "Only PRs this viewer has already commented on." })),
	uncommented: Type.Optional(Type.Boolean({ description: "Only PRs this viewer has not commented on yet." })),
	include_all: Type.Optional(
		Type.Boolean({ description: "Show approval counts for every PR instead of only single-approval PRs." }),
	),
});

/**
 * Provenance recorded next to every durable report entry, so a report restored
 * after a restart says how old its data is instead of silently looking fresh.
 * All of that logic lives in durable.ts; this file only wires it in.
 */

interface CountRow {
	number: number;
	url: string;
	title: string;
	base: string;
	approved: string[];
	changes: string[];
	externalApprovals: string[];
	historyCapped: boolean;
}

function countRows(
	prs: RawPr[],
	policy: ReviewerPolicy,
	includeDrafts: boolean,
	branch?: string,
	approver?: string,
): CountRow[] {
	return prs
		.filter((pr) => (includeDrafts || !pr.isDraft) && (!branch || pr.baseRefName === branch))
		.map((pr) => {
			const state = approvalState(pr, policy);
			return {
				number: pr.number,
				url: pr.url,
				title: pr.title,
				base: pr.baseRefName,
				approved: state.approvals.map((review) => review.login).sort(),
				changes: state.changes.map((review) => review.login).sort(),
				externalApprovals: state.externalApprovals.map((review) => review.login).sort(),
				historyCapped: (pr.reviews.totalCount ?? 0) > pr.reviews.nodes.length,
			};
		})
		.filter((row) => !approver || row.approved.includes(approver))
		.sort((a, b) => a.approved.length - b.approved.length || b.number - a.number);
}

/** One line, one cell: a pipe or newline would break the GFM row. */
function cell(value: string, width = 90): string {
	const clipped = value.length <= width ? value : value.slice(0, width - 1) + "…";
	return clipped.replace(/\n/g, " ").replace(/\|/g, "\\|");
}

/**
 * GFM table. The `#` cell is a bare tag, not a Markdown link: see the note in
 * analysis.ts `table()` -- Pi appends ` (url)` to a link whose text differs from
 * its target whenever OSC 8 is unavailable, which would push a URL onto its own
 * wrapped line and break the column. `--json` carries each `url` for opening.
 */
function countsReport(
	rows: CountRow[],
	cache: Cache,
	roster: CommitterRoster,
	hyperlinks = false,
): string {
	const histogram = new Map<number, number>();
	for (const row of rows) histogram.set(row.approved.length, (histogram.get(row.approved.length) ?? 0) + 1);
	const lines = [
		`openssl/openssl: approval counts for ${rows.length} open PR(s), cache ${cache.fetchedAt}`,
		`approvers counted: ${roster.logins.length} OSSLP commit-group members (fetched ${roster.fetchedAt}); ` +
			"GitHub authorAssociation is not used",
		`histogram: ${[...histogram].sort((a, b) => a[0] - b[0]).map(([count, prs]) => `${count} approval(s)=${prs} PRs`).join(", ")}`,
		"",
		"| # | approvals | approved | changes | external | flags | base | title |",
		"|---|---|---|---|---|---|---|---|",
	];
	for (const row of rows) {
		const flags = [row.historyCapped ? "history capped" : ""].filter(Boolean).join(", ") || "-";
		lines.push(
			`| ${cell(`#${row.number}`)} | ${row.approved.length} ` +
				`| ${cell(row.approved.join(", ") || "-")} | ${cell(row.changes.join(", ") || "-")} ` +
				`| ${cell(row.externalApprovals.join(", ") || "-")} | ${cell(flags)} | ${cell(row.base)} | ${cell(row.title)} |`,
		);
	}
	if (!rows.length) lines.push("| _(none)_ | | | | | | | |");
	return lines.join("\n");
}

export default function opensslPrApprovals(pi: ExtensionAPI) {
	const exec: ExecFn = async (command, args, options) => {
		const result = await pi.exec(command, args, options);
		return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", code: result.code ?? 0 };
	};
	let inFlight: Promise<Cache> | undefined;
	let rosterInFlight: Promise<CommitterRoster> | undefined;
	/** Newest durable run on the active branch, rebuilt on every session_start. */
	let lastRun: RestoredRun | undefined;

	/**
	 * Rebuild from getBranch(), never getEntries(): abandoned branches are
	 * alternative histories, and a report from one must not resurrect as "latest".
	 */
	function restoreLastRun(ctx: { sessionManager: { getBranch(): readonly any[] } }): void {
		lastRun = newestRestoredRun(ctx.sessionManager.getBranch());
	}

	pi.on("session_start", async (_event, ctx) => {
		restoreLastRun(ctx);
	});

	/**
	 * Committer roster from OSSLP (`group_members`). This is the ONLY definition of
	 * committer used here; GitHub authorAssociation is never consulted (it reports
	 * 160 MEMBER reviewers against 31 actual committers).
	 *
	 * `requireOsslp` is true whenever GitHub data is being fetched, because the
	 * fetcher needs the roster to decide which PRs are candidates. A cache-only run
	 * may use the on-disk roster. Neither path falls back to an association rule:
	 * without a roster the run fails loudly instead of over-counting approvals.
	 *
	 * Two routes, because the two callers differ. A tool gets `ctx.executeTool()`
	 * and so can reach the registered MCP tool (which is `codemode`-exposed by
	 * default and therefore not directly callable). A command handler gets
	 * `ExtensionCommandContext`, which has NO `executeTool()`, so it falls back to
	 * speaking the transport in mcp.json itself: streamable HTTP for a `url` entry,
	 * or stdio (spawning the configured `command`/`args`) for a `command` entry.
	 * Reaching the tool and fetching the roster are separate concerns: see
	 * resolveOsslpReachability for the first, osslpTransport for the second.
	 */
	async function ensureRoster(
		requireOsslp: boolean,
		signal: AbortSignal | undefined,
		callTool: ToolCaller | undefined,
		commandContext?: { agentDir: string; cwd?: string },
	): Promise<CommitterRoster> {
		const cached = readCommitterRoster();
		if (cached) {
			const fresh = Date.now() - Date.parse(cached.fetchedAt) < COMMITTERS_TTL_MS;
			if (fresh) return cached;
			if (!requireOsslp) return cached;
		}
		if (!requireOsslp) {
			throw new Error(
				`no OSSLP committer roster at ${committersCachePath()}; run once as an agent turn (tool) to fetch it`,
			);
		}
		const reachability = resolveOsslpReachability(pi.getAllTools(), pi.getMcpServers());
		if (reachability.kind === "unconfigured" || reachability.kind === "disconnected") {
			throw new Error(osslpUnavailableMessage(reachability));
		}
		if (rosterInFlight) return rosterInFlight;
		const promise = (async () => {
			let lastError: unknown;
			// A tool context can call the registered MCP tool. A command context cannot, so
			// it uses the HTTP transport instead; both produce the same roster payload.
			if (callTool) {
				for (const name of OSSLP_TOOL_NAMES) {
					try {
						const outcome = await callTool(name, { group: COMMIT_GROUP }, { signal });
						// executeTool never rejects for tool failures; it reports isError.
						const roster = parseGroupMembersPayload(mcpResultText(outcome.result, name));
						writeCommitterRosterAtomic(committersCachePath(), roster);
						return roster;
					} catch (error) {
						lastError = error;
					}
				}
			} else {
				const transport = osslpTransport({
					agentDir: commandContext?.agentDir ?? defaultAgentDir(),
					cwd: commandContext?.cwd,
				});
				if ("error" in transport) {
					// Not a transport failure: the server is disabled or absent from mcp.json.
					throw new Error(
						`OSSLP \`${reachability.toolName}\` is reachable from the agent, but a command cannot fetch the ` +
							`roster: ${transport.error}. Run the gh_single_approval_prs tool once to seed ` +
							`${committersCachePath()}.`,
					);
				}
				try {
					const text =
						transport.kind === "http"
							? await fetchRosterOverHttp(transport.url, { signal })
							: await fetchRosterOverStdio(transport, { signal });
					const roster = parseGroupMembersPayload(text);
					writeCommitterRosterAtomic(committersCachePath(), roster);
					return roster;
				} catch (error) {
					lastError = error;
				}
			}
			throw new Error(
				osslpUnavailableMessage(reachability, lastError === undefined ? "no transport available" : errorMessage(lastError)),
			);
		})().finally(() => {
			if (rosterInFlight === promise) rosterInFlight = undefined;
		});
		rosterInFlight = promise;
		return promise;
	}

	async function ensureCache(
		policy: ReviewerPolicy,
		mode: RefreshMode,
		signal: AbortSignal | undefined,
		onProgress: (progress: FetchProgress) => void,
	): Promise<Cache> {
		const existing = readCache();
		if (mode === "never") {
			if (!existing) throw new Error("no current-schema cache; run --refresh=full first");
			return existing;
		}
		if (mode === "auto" && existing && Date.now() - Date.parse(existing.fetchedAt) < CACHE_TTL_MS) {
			return existing;
		}
		// All pi sessions in this process share one refresh. Atomic replacement and
		// validation ensure another process can never observe partial JSON.
		if (inFlight) return inFlight;
		const promise = refreshCache(exec, policy, mode, existing, signal, onProgress)
			.then((cache) => {
				writeCacheAtomic(defaultCachePath(), cache);
				return cache;
			})
			.finally(() => {
				if (inFlight === promise) inFlight = undefined;
			});
		inFlight = promise;
		return promise;
	}

	/**
	 * The same selection logic as ensureCache, but reporting which path it took.
	 * Callers use this to record provenance; the cache itself never changes.
	 * A fresh `auto` cache reports `never`, because no network check happened.
	 */
	const runMeta = (cache: Cache, mode: RefreshMode, roster: CommitterRoster): RunMeta =>
		buildRunMeta(cache, mode, roster, CACHE_TTL_MS);

	/**
	 * The authenticated GitHub login, for the --mine / --uncommented views.
	 *
	 * `gh api user` is authoritative for the account gh acts as, so there is no
	 * separate identity to configure and drift. Resolution is lazy: a plain run
	 * never pays for it, and a cached login keeps --no-fetch offline.
	 */
	async function ensureViewer(needNetwork: boolean, signal?: AbortSignal): Promise<string> {
		const cached = readViewer();
		if (cached) {
			if (!needNetwork) return cached.login;
			if (Date.now() - Date.parse(cached.fetchedAt) < VIEWER_TTL_MS) return cached.login;
		}
		if (!needNetwork) {
			throw new Error(
				`no cached GitHub login at ${viewerCachePath()}; run once with --refresh=auto to resolve it`,
			);
		}
		const result = await pi.exec("gh", ["api", "user", "--jq", ".login"], { timeout: 30_000, signal });
		if (result.code !== 0) {
			throw new Error(`gh api user failed (${result.code}): ${(result.stderr ?? "").trim() || "no detail"}`);
		}
		const viewer = parseViewerLogin(result.stdout ?? "");
		if (isUsableViewer(viewer)) writeViewerAtomic(viewerCachePath(), viewer);
		return viewer.login;
	}

	function viewOptions(
		args: {
			drafts?: boolean;
			branch?: string;
			status?: StatusFilter;
			sort?: SortMode;
			approver?: string;
			mine?: boolean;
			uncommented?: boolean;
		},
		viewer?: string,
	) {
		return {
			includeDrafts: args.drafts === true,
			branch: args.branch,
			status: args.status ?? "all",
			sort: args.sort ?? "oldest",
			approver: args.approver,
			viewer,
			commentedByViewer: args.mine === true,
			notCommentedByViewer: args.uncommented === true,
		};
	}

	/**
	 * Linkification happens at render time, so the stored entry stays plain text
	 * (greppable, identical to stdout).
	 *
	 * Links are now Markdown (`[#34286](url)`), not OSC 8 escapes, so the target
	 * travels in the source text itself. The Markdown component decides whether
	 * the terminal can draw them as clickable.
	 *
	 * `includeTables` controls whether `#N` tags inside GFM table rows get
	 * linkified. When OSC 8 is available the link renders as just the visible
	 * text (no URL spillover), so table alignment is safe. When it is not, the
	 * renderer appends ` (url)` which wraps and breaks the column — so table
	 * rows stay bare tags unless the terminal can handle it.
	 */
	const renderReport = (data: { text: string; linkMap?: Record<string, string> }, includeTables = false): string => {
		if (!data.linkMap) return data.text;
		return linkifyPrNumbers(data.text, data.linkMap, { includeTables });
	};

	pi.registerEntryRenderer(REPORT_ENTRY, (entry, { expanded }, theme) => {
		const data = entry.data as {
			preview: string;
			full: string;
			linkMap?: Record<string, string>;
			meta?: RunMeta;
		};
		const canLink = getCapabilities().hyperlinks;
		// The report is GFM, so it must go through the Markdown component: a plain
		// Text would print the pipe rows literally instead of drawing a table.
		// paddingX 0 keeps the table flush and lets it use the full width.
		if (expanded) {
			return new Markdown(renderReport({ text: data.full, linkMap: data.linkMap }, canLink), 0, 0, getMarkdownTheme());
		}
		// When detection may be wrong (tmux, unknown terminal), point at the escape
		// hatch rather than leaving the user puzzled.
		const hint = canLink
			? ""
			: theme.fg(
					"dim",
					"\nlinks off: terminal not detected as OSC 8 capable; PI_HYPERLINKS=1 forces clickable links (run --json for PR numbers to open by hand).",
				);
		// paddingX 0: the table is already column-aligned and must not be indented.
		// The hint and provenance stay separate Text children so they are not parsed
		// as Markdown. Provenance is dim and sits above the table so the numbers are
		// never read without knowing how old they are.
		const container = new Container();
		if (data.meta) container.addChild(new Text(theme.fg("dim", provenanceLine(data.meta)), 0, 0));
		container.addChild(new Markdown(renderReport({ text: data.preview, linkMap: data.linkMap }, canLink), 0, 0, getMarkdownTheme()));
		if (hint) container.addChild(new Text(hint, 0, 0));
		return container;
	});

	// The merge report is the same shape of durable entry: GFM text plus provenance.
	pi.registerEntryRenderer(MERGE_ENTRY, (entry, { expanded }, theme) => {
		const data = entry.data as { preview: string; meta?: RunMeta; linkMap?: Record<string, string> };
		const canLink = getCapabilities().hyperlinks;
		if (expanded) {
			return new Markdown(renderReport({ text: data.preview, linkMap: data.linkMap }, canLink), 0, 0, getMarkdownTheme());
		}
		const container = new Container();
		if (data.meta) container.addChild(new Text(theme.fg("dim", provenanceLine(data.meta)), 0, 0));
		container.addChild(new Markdown(renderReport({ text: data.preview, linkMap: data.linkMap }, canLink), 0, 0, getMarkdownTheme()));
		return container;
	});

	pi.registerTool({
		name: "gh_single_approval_prs",
		label: "Single-Approval PRs",
		description:
			"Find open openssl/openssl PRs with exactly ONE standing committer approval and classify outstanding " +
			"reviewer feedback. Each eligible reviewer's latest DECISION counts: later comments/pending reviews do " +
			"not erase an approval, dismissed approvals do not count, and repeated decisions count once. Drafts are " +
			"excluded by default. Waiting means unresolved review threads or committer feedback without a later " +
			"author response; 'clear' is NOT a merge-readiness verdict. Uses a validated cache and incremental " +
			"refreshes. Read-only: never approves, merges or comments.",
		promptSnippet: "List openssl/openssl PRs with exactly one standing committer approval and outstanding-feedback status",
		promptGuidelines: [
			"Use gh_single_approval_prs when the user asks which OpenSSL PRs have one approval, need a second " +
				"reviewer, or have unanswered reviewer feedback.",
			"Do not pass refresh=full to gh_single_approval_prs for routine queries: auto reuses a 10-minute cache " +
				"and incrementally refreshes stale data. Use refresh=never for offline/cache-only answers.",
			"Pass include_all to gh_single_approval_prs for approval counts across many PRs. Reports are never " +
				"truncated; details carries the same rows as structured data.",
			"Do not re-derive approval counts from `gh search prs --review approved` or reviewDecision: search " +
				"matches PRs ever approved, and review events include dismissed and superseded decisions.",
		],
		parameters: Params,
		async execute(_id, params, signal, onUpdate, ctx) {
			const progress = (message: string) => onUpdate?.({ content: [{ type: "text", text: message }], details: {} });
			progress("loading committer roster from OSSLP...");
			const roster = await ensureRoster(params.refresh !== "never", signal, ctx.executeTool.bind(ctx));
			// Resolve the caller's login so every report can say whether they already
			// commented. Cached, so this is free on a warm cache; a failure degrades to
			// an unannotated report instead of failing the tool.
			let viewer: string | undefined = params.viewer;
			if (!viewer) {
				progress("resolving GitHub login...");
				viewer = await ensureViewer(params.refresh !== "never", signal).catch(() => undefined);
			}
			const policy: ReviewerPolicy = { committers: committerSet(roster), fetchedAt: roster.fetchedAt };
			progress("loading PR cache...");
			const cache = await ensureCache(policy, params.refresh ?? "auto", signal, (p) => {
				progress(`${p.phase}: ${p.fetched}/${p.total}${p.detail ? ` (${p.detail})` : ""}`);
			});
			if (params.include_all) {
				const rows = countRows(cache.prs, policy, params.drafts === true, params.branch, params.approver);
				return {
					content: [{ type: "text", text: countsReport(rows, cache, roster) }],
					details: { fetchedAt: cache.fetchedAt, total: rows.length, rows, committers: roster.logins.length },
				};
			}
			const analysis = analyse(cache, viewOptions(params, viewer), policy);
			return {
				content: [{ type: "text", text: report(analysis, { viewer }) }],
				details: analysis,
			};
		},
	});


	pi.registerTool({
		name: "gh_ready_to_merge_prs",
		label: "Ready-to-Merge PRs",
		description:
			"Find open openssl/openssl PRs that are ready to merge. Ready means the 'approval: ready to merge' " +
			"label is present, no 'hold:' label is present, no reviewer has a standing change request, the PR is " +
			"not a draft and not conflicting, and at least two committers have approved. This follows " +
			"CONTRIBUTING.md 'The review process'; GitHub's mergeStateStatus is NOT used because this repo has no " +
			"branch protection or rulesets, so it does not encode the approval process. Pass blocked=true to list " +
			"blocked PRs with the reason each is blocked. Read-only: never approves, merges or comments.",
		promptSnippet: "List openssl/openssl PRs that are ready to merge, or blocked with reasons",
		promptGuidelines: [
			"Use gh_ready_to_merge_prs when the user asks which OpenSSL PRs are ready to merge or mergeable.",
			"Do not infer merge readiness from GitHub mergeStateStatus or reviewDecision: this repo has no branch " +
				"protection, so those do not reflect the approval-label process.",
			"Pass blocked=true to gh_ready_to_merge_prs to see why PRs that carry the ready label are still blocked.",
		],
		parameters: MergeParams,
		async execute(_id, params, signal, onUpdate, ctx) {
			const progress = (message: string) => onUpdate?.({ content: [{ type: "text", text: message }], details: {} });
			progress("loading committer roster from OSSLP...");
			const roster = await ensureRoster(params.refresh !== "never", signal, ctx.executeTool.bind(ctx));
			const policy: ReviewerPolicy = { committers: committerSet(roster), fetchedAt: roster.fetchedAt };
			progress("loading PR cache...");
			const cache = await ensureCache(policy, params.refresh ?? "auto", signal, (p) => {
				progress(`${p.phase}: ${p.fetched}/${p.total}${p.detail ? ` (${p.detail})` : ""}`);
			});
			const filter: MergeFilter = {
				drafts: params.drafts === true,
				branch: params.branch,
				verdict: params.blocked ? undefined : "ready",
				approver: params.approver,
			};
			const analysis = analyseMerge(cache.prs, policy, filter);
			return {
				content: [{ type: "text", text: mergeReport(analysis, { showBlocked: params.blocked === true }) }],
				details: analysis,
			};
		},
	});

	pi.registerCommand("ossl-ready-to-merge", {
		description: "List openssl/openssl PRs that are ready to merge (--help for filters and refresh modes)",
		getArgumentCompletions: (prefix: string) => {
			const flags = ["--refresh=", "--no-fetch", "--full", "--json", "--blocked", "--ready", "--drafts", "--branch", "--approver", "--help"];
			const items = flags.filter((flag) => flag.startsWith(prefix || "--"));
			return items.length ? items.map((flag) => ({ value: flag, label: flag })) : null;
		},
		handler: async (raw, ctx) => {
			let args: MergeCommandArgs;
			try {
				args = parseMergeArgs(raw);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (ctx.hasUI) ctx.ui.notify(message, "error");
				else console.error(message);
				return;
			}
			if (args.help) {
				if (ctx.hasUI) ctx.ui.notify(MERGE_USAGE, "info");
				else console.log(MERGE_USAGE);
				return;
			}

			let cache: Cache;
			let policy: ReviewerPolicy;
			let roster: CommitterRoster;
			try {
				ctx.ui.setStatus("pr-approvals", "loading committer roster from OSSLP...");
				roster = await ensureRoster(args.refresh !== "never", ctx.signal, undefined, {
					agentDir: process.env.PI_CODING_AGENT_DIR ?? defaultAgentDir(),
					cwd: ctx.cwd,
				});
				policy = { committers: committerSet(roster), fetchedAt: roster.fetchedAt };
				cache = await ensureCache(policy, args.refresh, ctx.signal, (progress) => {
					ctx.ui.setStatus(
						"pr-approvals",
						`${progress.phase}: ${progress.fetched}/${progress.total}${progress.detail ? ` (${progress.detail})` : ""}`,
					);
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (ctx.hasUI) ctx.ui.notify(message, "error");
				else console.error(message);
				return;
			} finally {
				ctx.ui.setStatus("pr-approvals", undefined);
			}

			const meta = runMeta(cache, args.refresh, roster);
			const filter: MergeFilter = {
				drafts: args.includeDrafts,
				branch: args.branch,
				// The default answer is the ready set. --blocked widens the scope to every
				// PR so the report can show both tables; it must not filter the ready set
				// out, or the run would claim "0 ready" while listing the blocked ones.
				verdict: args.blocked ? undefined : "ready",
				approver: args.approver,
			};
			const analysis = analyseMerge(cache.prs, policy, filter);
			const preview = mergeReport(analysis, { showBlocked: args.blocked });
			const linkMap: Record<string, string> = {};
			for (const row of analysis.results) linkMap[`#${row.number}`] = row.url;

			if (args.json) {
				const serialized = JSON.stringify(analysis, null, 2) + "\n";
				if (args.jsonPath) {
					fs.mkdirSync(path.dirname(path.resolve(args.jsonPath)), { recursive: true });
					fs.writeFileSync(args.jsonPath, serialized, "utf8");
					if (ctx.hasUI) ctx.ui.notify(`wrote ${args.jsonPath}`, "info");
					else console.log(args.jsonPath);
				} else if (ctx.hasUI) {
					const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openssl-ready-to-merge-"));
					const output = path.join(dir, "merge.json");
					fs.writeFileSync(output, serialized, { encoding: "utf8", mode: 0o600 });
					ctx.ui.notify(`wrote ${output}`, "info");
				} else {
					process.stdout.write(serialized);
				}
				return;
			}

			if (ctx.hasUI) {
				pi.appendEntry(MERGE_ENTRY, { preview, meta, linkMap, savedAt: new Date().toISOString() });
				ctx.ui.notify(
					`${analysis.ready} ready to merge; report added to the transcript (${provenanceLine(meta)})`,
					analysis.ready ? "info" : "warning",
				);
			} else {
				console.error(provenanceLine(meta));
				console.log(preview);
			}
		},
	});

	pi.registerCommand("ossl-gh-single-approval", {
		description: "List openssl/openssl PRs with one standing committer approval (--help for filters and refresh modes)",
		getArgumentCompletions: (prefix: string) => {
			const flags = [
				"--refresh=",
				"--no-fetch",
				"--full",
				"--json",
				"--json-from-session",
				"--counts",
				"--all",
				"--drafts",
				"--branch",
				"--status",
				"--sort",
				"--approver",
				"--mine",
				"--uncommented",
				"--help",
			];
			const items = flags.filter((flag) => flag.startsWith(prefix || "--"));
			return items.length ? items.map((flag) => ({ value: flag, label: flag })) : null;
		},
		handler: async (raw, ctx) => {
			let args: CommandArgs;
			try {
				args = parseCommandArgs(raw);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (ctx.hasUI) ctx.ui.notify(message, "error");
				else console.error(message);
				return;
			}
			if (args.help) {
				if (ctx.hasUI) ctx.ui.notify(USAGE, "info");
				else console.log(USAGE);
				return;
			}

			// Answer straight from the durable session entry: no network, no roster, no cache.
			if (args.jsonFromSession) {
				restoreLastRun(ctx);
				if (!lastRun) {
					const message = "no saved --json result on this session branch; run /ossl-gh-single-approval --json first";
					if (ctx.hasUI) ctx.ui.notify(message, "warning");
					else console.error(message);
					return;
				}
				// A report entry has an analysis but no JSON payload; a --json entry is the
				// reverse. Either way, emit whatever the newest run actually stored.
				const data = lastRun.payload ?? lastRun.analysis;
				const payload = { savedAt: lastRun.savedAt, meta: lastRun.meta, data };
				const serialized = JSON.stringify(payload, null, 2) + "\n";
				if (ctx.hasUI) {
					const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openssl-single-approval-prs-"));
					const output = path.join(dir, "analysis.json");
					fs.writeFileSync(output, serialized, { encoding: "utf8", mode: 0o600 });
					ctx.ui.notify(`wrote ${output} (saved ${lastRun.savedAt}, ${ageText(Date.now() - Date.parse(lastRun.savedAt))})`, "info");
				} else {
					process.stdout.write(serialized);
				}
				return;
			}

			let cache: Cache;
			let policy: ReviewerPolicy;
			let roster: CommitterRoster;
			// Always resolved: "which have I commented on?" is the question this view exists
			// to answer, so it must not need a flag to appear. A cached login costs no
			// network; only a stale/missing one triggers `gh api user`, and a failure
			// degrades to an unannotated report rather than killing the run.
			let viewer: string | undefined;
			try {
				viewer = await ensureViewer(args.refresh !== "never", ctx.signal);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (ctx.hasUI) ctx.ui.notify(`viewer unknown, 'mine' column omitted: ${message}`, "warning");
				else console.error(`viewer unknown, 'mine' column omitted: ${message}`);
			}
			try {
				ctx.ui.setStatus("pr-approvals", "loading committer roster from OSSLP...");
				// Command contexts have no executeTool, so the roster is fetched over
				// streamable HTTP instead of through the registered MCP tool.
				roster = await ensureRoster(args.refresh !== "never", ctx.signal, undefined, {
					agentDir: process.env.PI_CODING_AGENT_DIR ?? defaultAgentDir(),
					cwd: ctx.cwd,
				});
				policy = { committers: committerSet(roster), fetchedAt: roster.fetchedAt };
				cache = await ensureCache(policy, args.refresh, ctx.signal, (progress) => {
					ctx.ui.setStatus(
						"pr-approvals",
						`${progress.phase}: ${progress.fetched}/${progress.total}${progress.detail ? ` (${progress.detail})` : ""}`,
					);
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (ctx.hasUI) ctx.ui.notify(message, "error");
				else console.error(message);
				return;
			} finally {
				ctx.ui.setStatus("pr-approvals", undefined);
			}

			const meta = runMeta(cache, args.refresh, roster);
			const counts = args.counts
				? countRows(cache.prs, policy, args.includeDrafts, args.branch, args.approver)
				: undefined;
			const analysis = counts ? undefined : analyse(cache, viewOptions(args, viewer), policy);
			// Map every "#<number>" in the output to its PR. Only numbers that actually
			// appear get a link, so a mention in a title cannot hijack the link target.
			const linkMap: Record<string, string> = {};
			for (const row of counts ?? (analysis as Analysis).results) {
				linkMap[`#${row.number}`] = (row as { url?: string }).url ?? `https://github.com/openssl/openssl/pull/${row.number}`;
			} const preview = counts
				? countsReport(counts, cache, roster)
				: report(analysis as Analysis, { markdownLinks: true, viewer });
			const full = preview;

			if (args.json) {
				const payload = counts
					? { fetchedAt: cache.fetchedAt, total: counts.length, rows: counts }
					: analysis;
				const serialized = JSON.stringify(payload, null, 2) + "\n";
				// Persist this exact payload in the session, so --json-from-session can
				// answer after a restart without repeating a multi-minute fetch. The
				// stored shape is the file shape, so the two never disagree.
				// Session-scoped on purpose: view filters from one session must not leak
				// into another, so this is not the shared on-disk cache.
				if (ctx.hasUI) {
					pi.appendEntry(JSON_ENTRY, { savedAt: new Date().toISOString(), meta, payload });
				}
				if (args.jsonPath) {
					fs.mkdirSync(path.dirname(path.resolve(args.jsonPath)), { recursive: true });
					fs.writeFileSync(args.jsonPath, serialized, "utf8");
					if (ctx.hasUI) ctx.ui.notify(`wrote ${args.jsonPath}`, "info");
					else console.log(args.jsonPath);
				} else if (ctx.hasUI) {
					const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openssl-single-approval-prs-"));
					const output = path.join(dir, "analysis.json");
					fs.writeFileSync(output, serialized, { encoding: "utf8", mode: 0o600 });
					ctx.ui.notify(`wrote ${output}`, "info");
				} else {
					process.stdout.write(serialized);
				}
				return;
			}

			if (ctx.hasUI) {
				pi.appendEntry(REPORT_ENTRY, { preview, full, analysis, counts, linkMap, meta, savedAt: new Date().toISOString() });
				const matched = counts ? counts.length : (analysis as Analysis).singleApproval;
				ctx.ui.notify(
					`${matched} matching PR(s); report added to the transcript (${provenanceLine(meta)})`,
					matched ? "info" : "warning",
				);
			} else {
				// No TUI: print the Markdown source as-is. Links stay `[#N](url)`, which
				// is both readable and re-renderable by anything downstream. Provenance
				// goes to stderr so it never contaminates piped report output.
				console.error(provenanceLine(meta));
				console.log(preview);
			}
		},
	});
}
