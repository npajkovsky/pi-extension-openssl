/**
 * OSSLP committer roster — the authority on "is this person an OpenSSL committer?".
 *
 * NOT GitHub's authorAssociation. Measured on the live repo: GitHub reports
 * MEMBER for 160 distinct reviewers, while the OSSLP `commit` group has only 31
 * active members. So an association rule is far too permissive: #30592 and
 * #34296 look like single approvals under it, but their sole approver
 * (quarckster) is not a committer, and quarckster/baentsch comments would be
 * counted as committer feedback.
 *
 * The roster is read through the OSSLP MCP server that is already in the session
 * (mcp.json -> mcpServers.osslp, tool `group_members`). It is cached on disk so
 * analysis stays offline and instant; the roster is small (31 logins) and
 * membership changes rarely.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const COMMIT_GROUP = "commit";
/**
 * Names the OSSLP MCP tool may appear under. pi registers MCP tools as
 * `mcp__<server>__<tool>`; both spellings are accepted so a renamed server does
 * not silently disable the roster.
 */
export const OSSLP_TOOL_NAMES = ["mcp__osslp__group_members", "mcp__osslp__groupMembers"] as const;
export const OSSLP_TOOL = OSSLP_TOOL_NAMES[0];
export const OSSLP_SERVER = "osslp";
/**
 * Name of the codemode tool, the only route to an MCP tool that has `codemode` or
 * `deferred` exposure: such tools are callable from codemode scripts but are NOT
 * declared to the model, so they never appear as a directly callable tool.
 */
export const CODEMODE_TOOL = "codemode";
export const COMMITTERS_SCHEMA_VERSION = 1;
export const COMMITTERS_TTL_MS = 24 * 60 * 60 * 1000;

export interface CommitterRoster {
	schemaVersion: number;
	group: string;
	fetchedAt: string;
	logins: string[];
}

export function committersCachePath(): string {
	return path.join(os.homedir(), ".cache", "pi-extension-openssl", "committers.json");
}

export function normaliseLogin(login: string): string {
	return login.trim().toLowerCase();
}

export function isUsableRoster(value: unknown): value is CommitterRoster {
	if (!value || typeof value !== "object") return false;
	const roster = value as Partial<CommitterRoster>;
	return (
		roster.schemaVersion === COMMITTERS_SCHEMA_VERSION &&
		roster.group === COMMIT_GROUP &&
		Array.isArray(roster.logins) &&
		roster.logins.length > 0 &&
		roster.logins.every((login) => typeof login === "string" && login.length > 0) &&
		typeof roster.fetchedAt === "string" &&
		Number.isFinite(Date.parse(roster.fetchedAt))
	);
}

export function readCommitterRoster(file = committersCachePath()): CommitterRoster | undefined {
	try {
		const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		return isUsableRoster(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export function writeCommitterRosterAtomic(file: string, roster: CommitterRoster): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	let fd: number | undefined;
	try {
		fd = fs.openSync(temporary, "wx", 0o600);
		fs.writeFileSync(fd, JSON.stringify(roster), "utf8");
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

/**
 * Parse the `group_members` payload. Members are identity lists mixing plain
 * strings with typed entries ({"nick": ...}, {"github": ...}, ...); only GitHub
 * logins matter for matching PR review authors.
 */
export function parseGroupMembersPayload(text: string, group = COMMIT_GROUP): CommitterRoster {
	let payload: any;
	try {
		payload = JSON.parse(text);
	} catch (error) {
		throw new Error(`OSSLP group_members returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (payload?.group && payload.group !== group) {
		throw new Error(`OSSLP returned group ${JSON.stringify(payload.group)}, expected ${JSON.stringify(group)}`);
	}
	if (!Array.isArray(payload?.members)) {
		throw new Error("OSSLP group_members payload has no members array");
	}
	const logins = new Set<string>();
	for (const member of payload.members) {
		if (!Array.isArray(member)) continue;
		for (const identity of member) {
			if (identity && typeof identity === "object" && typeof identity.github === "string" && identity.github) {
				logins.add(normaliseLogin(identity.github));
			}
		}
	}
	if (!logins.size) throw new Error("OSSLP commit group has no GitHub logins; refusing an empty roster");
	// payload.count counts PEOPLE; logins counts GitHub identities. They differ by
	// design (some people have no GitHub login, some have several), so never
	// assert equality between the two.
	return {
		schemaVersion: COMMITTERS_SCHEMA_VERSION,
		group,
		fetchedAt: new Date().toISOString(),
		logins: [...logins].sort(),
	};
}

/** Build the Set used by analysis, so lookups are O(1) per reviewer. */
export function committerSet(roster: CommitterRoster): Set<string> {
	return new Set(roster.logins.map(normaliseLogin));
}

/**
 * Who "I" am, for the `--mine` view.
 *
 * Resolved from `gh api user`, which is authoritative for the authenticated CLI
 * account: it is the same identity whose approvals and comments GitHub attributes
 * to this machine, so there is no configuration to drift out of sync. Cached on
 * disk so a `--no-fetch` run needs no network. A missing viewer is never guessed
 * at -- an unknown identity would silently mislabel every row.
 */
export interface Viewer {
	schemaVersion: number;
	login: string;
	fetchedAt: string;
}

export const VIEWER_SCHEMA_VERSION = 1;
export const VIEWER_TTL_MS = 24 * 60 * 60 * 1000;

export function viewerCachePath(): string {
	return path.join(os.homedir(), ".cache", "pi-extension-openssl", "viewer.json");
}

export function isUsableViewer(value: unknown): value is Viewer {
	if (!value || typeof value !== "object") return false;
	const viewer = value as Partial<Viewer>;
	return (
		viewer.schemaVersion === VIEWER_SCHEMA_VERSION &&
		typeof viewer.login === "string" &&
		viewer.login.trim().length > 0 &&
		typeof viewer.fetchedAt === "string" &&
		Number.isFinite(Date.parse(viewer.fetchedAt))
	);
}

export function readViewer(file = viewerCachePath()): Viewer | undefined {
	try {
		const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		return isUsableViewer(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export function writeViewerAtomic(file: string, viewer: Viewer): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	let fd: number | undefined;
	try {
		fd = fs.openSync(temporary, "wx", 0o600);
		fs.writeFileSync(fd, JSON.stringify(viewer), "utf8");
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

/**
 * Parse `gh api user --jq .login` output. Rejects a login that cannot be one:
 * GitHub logins are alphanumeric with single hyphens, so a stray message from gh
 * is an error rather than an identity.
 */
export function parseViewerLogin(text: string, fetchedAt = new Date().toISOString()): Viewer {
	const login = normaliseLogin(text);
	if (!login) throw new Error("gh api user returned no login");
	if (!/^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/i.test(login)) {
		throw new Error(`gh api user returned a value that is not a GitHub login: ${JSON.stringify(text.trim())}`);
	}
	return { schemaVersion: VIEWER_SCHEMA_VERSION, login, fetchedAt };
}

/** Extracts the first text payload from an MCP tool result. */
export function mcpResultText(
	result: { content?: { type: string; text?: string }[]; isError?: boolean },
	toolName: string,
): string {
	if (result.isError) {
		throw new Error(`OSSLP ${toolName} failed: ${result.content?.map((part) => part.text).join(" ") ?? "no detail"}`);
	}
	const text = result.content?.find((part) => part.type === "text")?.text ?? "";
	if (!text) throw new Error(`OSSLP ${toolName} returned no text payload`);
	return text;
}

/**
 * How the session can reach the OSSLP `group_members` tool, and how it fails when it cannot.
 *
 * The distinction matters because the previous gate conflated two unrelated causes and
 * reported both as "the OSSLP MCP server is not connected". `codemode` is the DEFAULT
 * exposure for MCP servers: osslp is configured with no `exposure` key in mcp.json, so its
 * tools are callable from codemode scripts but are never declared to the model and therefore
 * never appear as a directly callable tool. A gate that only looked for a directly callable
 * `mcp__osslp__group_members` was false for the default configuration even though the server
 * was connected and the tool was perfectly reachable.
 */
export type OsslpReachability =
	/** The tool is directly callable (exposure "direct", or active after tool_search). */
	| { kind: "direct"; toolName: string }
	/** Reachable only through codemode (exposure "codemode"/"deferred"). */
	| { kind: "codemode"; toolName: string }
	/** Configured, but the server has not connected yet or is disabled. */
	| { kind: "disconnected" }
	/** Not configured at all (no mcp.json entry, no registration). */
	| { kind: "unconfigured" };

/** The subset of pi.getAllTools() this module needs. */
export interface ToolMetadata {
	name: string;
	exposure?: string;
}

/** The subset of pi.getMcpServers() this module needs. */
export interface RegisteredServer {
	name: string;
	config: { enabled?: boolean; exposure?: string; toolExposure?: Record<string, string> };
}

/** Exposure of one MCP tool: its `toolExposure` entry, else the server's `exposure`, else "codemode". */
export function osslpToolExposure(server: RegisteredServer | undefined, toolName: string): string {
	const config = server?.config;
	if (!config) return "codemode";
	const exact = config.toolExposure?.[toolName];
	if (exact) return exact;
	return config.exposure ?? "codemode";
}

/**
 * Resolve reachability from what the session actually reports. `tools` is
 * `pi.getAllTools()`, `servers` is `pi.getMcpServers()`.
 *
 * A tool listed in `tools` with a `codemode`/`deferred` exposure counts as codemode-reachable:
 * `pi.getAllTools()` reports every registered tool with its exposure, not only the declared
 * ones, so the presence of the entry proves the server connected.
 */
export function resolveOsslpReachability(tools: ToolMetadata[], servers: RegisteredServer[]): OsslpReachability {
	for (const toolName of OSSLP_TOOL_NAMES) {
		const tool = tools.find((candidate) => candidate.name === toolName);
		if (!tool) continue;
		const exposure = tool.exposure ?? osslpToolExposure(servers.find((s) => s.name === OSSLP_SERVER), toolName);
		if (exposure === "hidden") continue;
		if (exposure === "codemode" || exposure === "deferred") return { kind: "codemode", toolName };
		return { kind: "direct", toolName };
	}
	const server = servers.find((candidate) => candidate.name === OSSLP_SERVER);
	if (!server) return { kind: "unconfigured" };
	if (server.config.enabled === false) return { kind: "disconnected" };
	return { kind: "disconnected" };
}

/**
 * The error thrown when the roster cannot be fetched. Split by cause so the message tells the
 * operator what to actually do; "check /mcp" alone was wrong for the roster-cache and
 * exposure cases.
 */
export function osslpUnavailableMessage(
	reachability: OsslpReachability,
	detail?: string,
): string {
	const rosterPath = committersCachePath();
	if (reachability.kind === "unconfigured") {
		return (
			`OSSLP is not configured: no "${OSSLP_SERVER}" server in mcp.json and no registration. ` +
			`Committer counting needs the OSSLP \`${COMMIT_GROUP}\` group and will not fall back to GitHub ` +
			`authorAssociation. Add the server (see /mcp) or seed ${rosterPath}.`
		);
	}
	if (reachability.kind === "disconnected") {
		return (
			`OSSLP server "${OSSLP_SERVER}" is configured but not connected, so \`${OSSLP_TOOL}\` is unavailable. ` +
			`Check /mcp for its connection state, or seed the roster at ${rosterPath}.` +
			(detail ? ` (${detail})` : "")
		);
	}
	// Reached this line with a reachable tool: the fetch itself failed.
	return (
		`OSSLP \`${reachability.toolName}\` is reachable (${reachability.kind} exposure) but the roster fetch failed: ` +
		`${detail ?? "no detail"}. The roster cache at ${rosterPath} is unchanged.`
	);
}

/**
 * How the extension talks to OSSLP from a command handler, resolved from mcp.json
 * (project `.pi/mcp.json` first, then the agent dir).
 *
 * Commands get `ExtensionCommandContext`, which has no `executeTool()`: they cannot
 * route a call through the session's MCP connection, so they speak the transport
 * themselves. Both mcp.json shapes work: `url` (streamable HTTP) and
 * `command`/`args`/`env`/`cwd` (stdio). There is no shell and no `${VAR}` expansion
 * here; the values are used as written, which is enough for `env` literals.
 */
export type OsslpTransport =
	| { kind: "http"; url: string }
	| { kind: "stdio"; command: string; args: string[]; env?: Record<string, string>; cwd?: string };

export function osslpTransport(opts: { agentDir: string; cwd?: string }): OsslpTransport | { error: string } {
	const candidates = [
		path.join(opts.cwd ?? "", ".pi", "mcp.json"),
		path.join(opts.agentDir, "mcp.json"),
	];
	let server: any;
	for (const file of candidates) {
		try {
			const config = JSON.parse(fs.readFileSync(file, "utf8"));
			const entry = config?.mcpServers?.[OSSLP_SERVER];
			if (entry) {
				server = { ...entry, _file: file };
				break;
			}
		} catch {
			/* missing or unreadable: try the next candidate */
		}
	}
	if (!server) return { error: `no "${OSSLP_SERVER}" entry in ${candidates.join(" or ")}` };
	if (server.enabled === false) return { error: `the "${OSSLP_SERVER}" entry in ${server._file} is disabled` };
	// Mirror the harness: a `url` wins when both keys are present.
	if (typeof server.url === "string" && server.url) return { kind: "http", url: server.url };
	if (typeof server.command === "string" && server.command) {
		const args = Array.isArray(server.args)
			? server.args.filter((arg: unknown): arg is string => typeof arg === "string")
			: [];
		const env: Record<string, string> = {};
		if (server.env && typeof server.env === "object") {
			for (const [key, value] of Object.entries(server.env)) {
				if (typeof value === "string") env[key] = value;
			}
		}
		return {
			kind: "stdio",
			command: server.command,
			args,
			...(Object.keys(env).length ? { env } : {}),
			...(typeof server.cwd === "string" && server.cwd ? { cwd: server.cwd } : {}),
		};
	}
	return { error: `the "${OSSLP_SERVER}" entry in ${server._file} has neither a url nor a command` };
}

function parseSseMessages(text: string): any[] {
	const messages: any[] = [];
	for (const raw of text.split(/\r?\n/)) {
		if (!raw.startsWith("data:")) continue;
		const payload = raw.slice(5).trim();
		if (!payload) continue;
		try {
			messages.push(JSON.parse(payload));
		} catch {
			/* ignore non-JSON data lines such as keepalive comments */
		}
	}
	return messages;
}

/**
 * Fetch the roster over the MCP streamable-HTTP protocol directly, without the harness.
 *
 * Commands get `ExtensionCommandContext`, which has no `executeTool()`, so a command handler
 * cannot route a call through codemode or through the registered MCP tool. This is one of
 * the two dependency-free fallbacks for that path (see also fetchRosterOverStdio):
 * initialize, notify, then `tools/call`. It only speaks the subset osslp needs and
 * deliberately keeps no session (one call per invocation).
 */
export async function fetchRosterOverHttp(
	url: string,
	opts: { signal?: AbortSignal; timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<string> {
	const timeoutMs = opts.timeoutMs ?? 20000;
	const baseHeaders: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
		...opts.headers,
	};
	const post = async (body: unknown, sessionId?: string): Promise<Response> => {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		const onAbort = () => controller.abort();
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		try {
			const headers = sessionId ? { ...baseHeaders, "mcp-session-id": sessionId } : { ...baseHeaders };
			const response = await fetch(url, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				signal: controller.signal,
			});
			if (response.status >= 400) {
				const detail = await response.text().catch(() => "");
				throw new Error(`HTTP ${response.status} from ${url}${detail ? `: ${detail.slice(0, 200)}` : ""}`);
			}
			return response;
		} finally {
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
		}
	};
	const readResult = async (response: Response, id: number): Promise<any> => {
		const text = await response.text();
		const messages = text.trimStart().startsWith("{") ? [JSON.parse(text)] : parseSseMessages(text);
		const reply = messages.find((message) => message?.id === id);
		if (!reply) throw new Error(`no JSON-RPC reply for id ${id} from ${url}`);
		if (reply.error) throw new Error(`JSON-RPC error from ${url}: ${JSON.stringify(reply.error)}`);
		return reply.result;
	};

	const initialize = await post({
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "openssl-pr-approvals", version: "1.0.0" },
		},
	});
	const sessionId = initialize.headers.get("mcp-session-id") ?? undefined;
	await readResult(initialize, 1);
	if (sessionId) {
		await post({ jsonrpc: "2.0", method: "notifications/initialized" }, sessionId);
	}

	const call = await post(
		{
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "group_members", arguments: { group: COMMIT_GROUP } },
		},
		sessionId,
	);
	const result = await readResult(call, 2);
	return mcpResultText(result, OSSLP_TOOL);
}

/**
 * Fetch the roster over the stdio MCP transport directly, without the harness.
 *
 * The second fallback for command handlers: when the `osslp` mcp.json entry has
 * `command`/`args` instead of `url`, spawn it the way the session would and speak
 * the minimal newline-delimited JSON-RPC handshake: initialize,
 * notifications/initialized, tools/call. One child per invocation; it is killed
 * before returning, including on failure or abort.
 */
export async function fetchRosterOverStdio(
	spec: Extract<OsslpTransport, { kind: "stdio" }>,
	opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
	const timeoutMs = opts.timeoutMs ?? 20000;
	if (opts.signal?.aborted) throw new Error("OSSLP roster fetch aborted");
	const child = spawn(spec.command, spec.args, {
		stdio: ["pipe", "pipe", "pipe"],
		env: { ...process.env, ...(spec.env ?? {}) },
		...(spec.cwd ? { cwd: spec.cwd } : {}),
	});

	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(-4000);
	});
	// A child that dies before reading stdin makes write() emit EPIPE; the close/error
	// handlers below report the real failure, so swallow it here.
	child.stdin.on("error", () => {});

	const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
	let failure: Error | undefined;
	const failAll = (error: Error) => {
		if (failure) return;
		failure = error;
		for (const waiter of pending.values()) waiter.reject(error);
		pending.clear();
	};
	const exitDetail = (code: number | null, signal: NodeJS.Signals | null) =>
		`OSSLP stdio server "${spec.command}" exited before answering (code ${code ?? "none"}, signal ${signal ?? "none"})` +
		(stderr.trim() ? `: ${stderr.trim()}` : "");
	child.on("error", (error) => failAll(new Error(`failed to run "${spec.command}": ${error.message}`)));
	child.on("close", (code, signal) => failAll(new Error(exitDetail(code, signal))));

	let buffer = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		buffer += chunk;
		let newline: number;
		while ((newline = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, newline).replace(/\r$/, "").trim();
			buffer = buffer.slice(newline + 1);
			if (!line) continue;
			let message: any;
			try {
				message = JSON.parse(line);
			} catch {
				failAll(new Error(`OSSLP stdio server wrote non-JSON output: ${line.slice(0, 200)}`));
				continue;
			}
			// Server notifications and requests carry ids we never asked for; ignore them.
			if (typeof message?.id !== "number") continue;
			const waiter = pending.get(message.id);
			if (!waiter) continue;
			pending.delete(message.id);
			if (message.error) {
				waiter.reject(new Error(`JSON-RPC error from ${spec.command}: ${JSON.stringify(message.error)}`));
			} else {
				waiter.resolve(message.result);
			}
		}
	});

	const send = (message: unknown) => {
		if (failure) throw failure;
		child.stdin.write(JSON.stringify(message) + "\n");
	};
	const call = (id: number, method: string, params: object) =>
		new Promise<any>((resolve, reject) => {
			if (failure) {
				reject(failure);
				return;
			}
			pending.set(id, { resolve, reject });
			send({ jsonrpc: "2.0", id, method, params });
		});

	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			const error = new Error(
				`OSSLP stdio server "${spec.command}" did not answer within ${timeoutMs} ms` +
					(stderr.trim() ? `: ${stderr.trim()}` : ""),
			);
			failAll(error);
			reject(error);
		}, timeoutMs);
	});
	const onAbort = () => failAll(new Error("OSSLP roster fetch aborted"));
	opts.signal?.addEventListener("abort", onAbort, { once: true });

	try {
		const work = (async () => {
			await call(1, "initialize", {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "openssl-pr-approvals", version: "1.0.0" },
			});
			send({ jsonrpc: "2.0", method: "notifications/initialized" });
			const result = await call(2, "tools/call", { name: "group_members", arguments: { group: COMMIT_GROUP } });
			return mcpResultText(result ?? {}, OSSLP_TOOL);
		})();
		return await Promise.race([work, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
		opts.signal?.removeEventListener("abort", onAbort);
		child.stdin.end();
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
	}
}

/** The agent config directory: `PI_CODING_AGENT_DIR`, else `~/.pi/agent` (pi's own default). */
export function defaultAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

/** Message of an unknown thrown value, for error text that must never read "[object Object]". */
export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
