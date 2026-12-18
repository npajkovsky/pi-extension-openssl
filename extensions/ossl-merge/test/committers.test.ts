import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
	COMMIT_GROUP,
	committerSet,
	committersCachePath,
	fetchRosterOverStdio,
	osslpTransport,
	osslpToolExposure,
	osslpUnavailableMessage,
	resolveOsslpReachability,
	isUsableRoster,
	mcpResultText,
	parseGroupMembersPayload,
	isUsableViewer,
	parseViewerLogin,
	readCommitterRoster,
	VIEWER_SCHEMA_VERSION,
	writeCommitterRosterAtomic,
} from "../committers.ts";

/** Real shape returned by mcp__osslp__group_members: identity lists mixing strings and typed entries. */
const PAYLOAD = JSON.stringify({
	count: 3,
	group: "commit",
	members: [
		["matt@openssl.org", "Matt Caswell", { nick: "Matt" }, { github: "mattcaswell" }],
		["levitte@openssl.org", "Richard Levitte", { ghe: "levitte" }],
		["esyr@openssl.org", { github: "esyr" }, { github: "JakubJelen" }],
	],
});

test("roster parsing extracts GitHub logins only, lower-cased and sorted", () => {
	const roster = parseGroupMembersPayload(PAYLOAD);
	assert.equal(roster.group, COMMIT_GROUP);
	assert.deepEqual(roster.logins, ["esyr", "jakubjelen", "mattcaswell"]);
	assert.equal(isUsableRoster(roster), true);
});

test("roster parsing refuses a wrong group, invalid JSON and an empty roster", () => {
	assert.throws(() => parseGroupMembersPayload(JSON.stringify({ group: "otc", members: [] })), /expected "commit"/);
	assert.throws(() => parseGroupMembersPayload("not json"), /invalid JSON/);
	assert.throws(() => parseGroupMembersPayload(JSON.stringify({ members: [["no github here"]] })), /no GitHub logins/);
});

test("a roster without GitHub logins is never accepted as usable", () => {
	assert.equal(isUsableRoster({ schemaVersion: 1, group: "commit", fetchedAt: new Date().toISOString(), logins: [] }), false);
	assert.equal(isUsableRoster({ schemaVersion: 1, group: "commit", fetchedAt: "nonsense", logins: ["esyr"] }), false);
});

test("roster is stored atomically", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "openssl-pr-committers-"));
	const file = path.join(dir, "committers.json");
	const roster = parseGroupMembersPayload(PAYLOAD);
	writeCommitterRosterAtomic(file, roster);
	assert.deepEqual(readCommitterRoster(file), roster);
	assert.deepEqual(readdirSync(dir), ["committers.json"]);
	writeFileSync(file, "{broken");
	assert.equal(readCommitterRoster(file), undefined);
});

test("committerSet matches case-insensitively, which is what analysis relies on", () => {
	const set = committerSet(parseGroupMembersPayload(PAYLOAD));
	assert.equal(set.has("mattcaswell"), true);
	assert.equal(set.has("esyr"), true);
	assert.equal(set.has("quarckster"), false);
});

test("MCP result text handling distinguishes error payloads", () => {
	assert.equal(mcpResultText({ content: [{ type: "text", text: "{}" }] }, "t"), "{}");
	assert.throws(() => mcpResultText({ isError: true, content: [{ type: "text", text: "boom" }] }, "t"), /boom/);
	assert.throws(() => mcpResultText({ content: [] }, "t"), /no text payload/);
	assert.equal(committersCachePath().endsWith("committers.json"), true);
});

test("reachability: a codemode/deferred MCP tool is reachable, not 'not connected'", () => {
	// pi reports an MCP tool's codemode exposure as "deferred" (toToolExposure maps codemode ->
	// deferred), so a default-configured osslp must resolve to the codemode route, not fail.
	assert.deepEqual(
		resolveOsslpReachability([{ name: "mcp__osslp__group_members", exposure: "deferred" }], [
			{ name: "osslp", config: {} },
		]),
		{ kind: "codemode", toolName: "mcp__osslp__group_members" },
	);
	assert.deepEqual(
		resolveOsslpReachability([{ name: "mcp__osslp__group_members", exposure: "codemode" }], []),
		{ kind: "codemode", toolName: "mcp__osslp__group_members" },
	);
});

test("reachability: a direct tool and a camelCase name are both accepted", () => {
	assert.deepEqual(
		resolveOsslpReachability([{ name: "mcp__osslp__groupMembers", exposure: "direct" }], []),
		{ kind: "direct", toolName: "mcp__osslp__groupMembers" },
	);
});

test("reachability: hidden tools and absent/disabled servers are distinguished", () => {
	assert.deepEqual(
		resolveOsslpReachability([{ name: "mcp__osslp__group_members", exposure: "hidden" }], [
			{ name: "osslp", config: {} },
		]),
		{ kind: "disconnected" },
	);
	assert.deepEqual(resolveOsslpReachability([], []), { kind: "unconfigured" });
	assert.deepEqual(
		resolveOsslpReachability([], [{ name: "osslp", config: { enabled: false } }]),
		{ kind: "disconnected" },
	);
});

test("each unreachable cause produces a distinct, actionable message", () => {
	const unconfigured = osslpUnavailableMessage({ kind: "unconfigured" });
	const disconnected = osslpUnavailableMessage({ kind: "disconnected" });
	const fetchFailed = osslpUnavailableMessage({ kind: "codemode", toolName: "mcp__osslp__group_members" }, "boom");

	// The old message claimed "not connected" for every cause; none of these may now.
	for (const message of [unconfigured, disconnected, fetchFailed]) {
		assert.doesNotMatch(message, /is not connected \(no mcp__osslp__group_members tool\)/);
		assert.match(message, /authorAssociation|roster fetch failed|not connected/);
	}
	assert.match(unconfigured, /not configured/);
	assert.match(disconnected, /configured but not connected/);
	// A reachable tool that failed to fetch must say so, not blame the connection.
	assert.match(fetchFailed, /reachable \(codemode exposure\) but the roster fetch failed: boom/);
	assert.match(fetchFailed, /committers\.json/);
});

test("server exposure is resolved from toolExposure before server exposure before default", () => {
	assert.equal(osslpToolExposure(undefined, "group_members"), "codemode");
	assert.equal(osslpToolExposure({ name: "osslp", config: {} }, "group_members"), "codemode");
	assert.equal(osslpToolExposure({ name: "osslp", config: { exposure: "direct" } }, "group_members"), "direct");
	// An exact toolExposure entry wins over the server default.
	assert.equal(
		osslpToolExposure(
			{ name: "osslp", config: { exposure: "codemode", toolExposure: { group_members: "direct" } } },
			"group_members",
		),
		"direct",
	);
});

test("transport resolution reads mcp.json for url and stdio entries, and refuses missing/disabled/incomplete ones", () => {
	const agentDir = mkdtempSync(path.join(tmpdir(), "osslp-endpoint-"));
	const write = (value: unknown) => writeFileSync(path.join(agentDir, "mcp.json"), JSON.stringify(value), "utf8");

	assert.match((osslpTransport({ agentDir }) as { error: string }).error, /no "osslp" entry/);

	write({ mcpServers: { osslp: { url: "http://172.31.254.2/" } } });
	assert.deepEqual(osslpTransport({ agentDir }), { kind: "http", url: "http://172.31.254.2/" });

	write({ mcpServers: { osslp: { url: "http://x/", enabled: false } } });
	assert.match((osslpTransport({ agentDir }) as { error: string }).error, /disabled/);

	write({
		mcpServers: {
			osslp: { command: "osslp-mcp-server", args: ["--stdio"], env: { OSSLP_API_BASE_URL: "https://api.openssl.org" } },
		},
	});
	assert.deepEqual(osslpTransport({ agentDir }), {
		kind: "stdio",
		command: "osslp-mcp-server",
		args: ["--stdio"],
		env: { OSSLP_API_BASE_URL: "https://api.openssl.org" },
	});

	// `args`, `env` and `cwd` are optional; a command entry without them is still valid.
	write({ mcpServers: { osslp: { command: "osslp-mcp-server" } } });
	assert.deepEqual(osslpTransport({ agentDir }), { kind: "stdio", command: "osslp-mcp-server", args: [] });

	write({ mcpServers: { osslp: { description: "neither transport" } } });
	assert.match((osslpTransport({ agentDir }) as { error: string }).error, /neither a url nor a command/);

	// The project file wins over the agent file.
	const cwd = mkdtempSync(path.join(tmpdir(), "osslp-project-"));
	mkdirSync(path.join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		path.join(cwd, ".pi", "mcp.json"),
		JSON.stringify({ mcpServers: { osslp: { url: "http://project/" } } }),
		"utf8",
	);
	assert.deepEqual(osslpTransport({ agentDir, cwd }), { kind: "http", url: "http://project/" });
});

/** A minimal stdio MCP server implementing initialize + group_members over NDJSON. */
const FAKE_STDIO_SERVER = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }) + "\\n");
  } else if (message.method === "tools/call") {
    if (process.env.FAKE_RPC_ERROR) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "boom" } }) + "\\n");
    } else if (message.params?.name !== "group_members" || message.params?.arguments?.group !== "commit") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "bad tools/call" } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: process.env.FAKE_PAYLOAD }] } }) + "\\n");
    }
  }
});
`;

function stdioFixture(env: Record<string, string>) {
	const dir = mkdtempSync(path.join(tmpdir(), "osslp-stdio-"));
	const script = path.join(dir, "fake-osslp.mjs");
	writeFileSync(script, FAKE_STDIO_SERVER, "utf8");
	return { kind: "stdio" as const, command: process.execPath, args: [script], env };
}

test("stdio transport runs the MCP handshake, passes env and parses the roster", async () => {
	const text = await fetchRosterOverStdio(stdioFixture({ FAKE_PAYLOAD: PAYLOAD }), { timeoutMs: 10000 });
	const roster = parseGroupMembersPayload(text);
	assert.deepEqual(roster.logins, ["esyr", "jakubjelen", "mattcaswell"]);
});

test("stdio transport surfaces JSON-RPC errors, a missing executable and a silent server", async () => {
	const fixture = stdioFixture({ FAKE_PAYLOAD: PAYLOAD });
	// The transport returns the raw payload text; parseGroupMembersPayload validates it.
	assert.equal(await fetchRosterOverStdio({ ...fixture, env: { FAKE_PAYLOAD: "not-json" } }, { timeoutMs: 10000 }), "not-json");

	await assert.rejects(
		fetchRosterOverStdio({ kind: "stdio", command: process.execPath, args: fixture.args, env: { FAKE_RPC_ERROR: "1" } }, { timeoutMs: 10000 }),
		/JSON-RPC error .*boom/,
	);

	await assert.rejects(
		fetchRosterOverStdio({ kind: "stdio", command: "/nonexistent/osslp-mcp-server", args: [] }, { timeoutMs: 10000 }),
		/failed to run/,
	);

	const silent = mkdtempSync(path.join(tmpdir(), "osslp-silent-"));
	const script = path.join(silent, "silent.mjs");
	writeFileSync(script, `import readline from "node:readline";\nreadline.createInterface({ input: process.stdin });\n`, "utf8");
	await assert.rejects(
		fetchRosterOverStdio({ kind: "stdio", command: process.execPath, args: [script] }, { timeoutMs: 200 }),
		/did not answer within 200 ms/,
	);
});

// --- viewer identity (--mine / --uncommented) ----------------------------

test("viewer login parses from gh api user output and is lower-cased", () => {
	const viewer = parseViewerLogin("NPajkovsky\n");
	assert.equal(viewer.login, "npajkovsky");
	assert.equal(viewer.schemaVersion, VIEWER_SCHEMA_VERSION);
	assert.ok(Number.isFinite(Date.parse(viewer.fetchedAt)));
});

test("a value that cannot be a GitHub login is rejected, not trusted", () => {
	// gh prints errors to stderr, but a misconfigured --jq could leak prose here.
	assert.throws(() => parseViewerLogin(""), /no login/);
	assert.throws(() => parseViewerLogin("   \n"), /no login/);
	assert.throws(() => parseViewerLogin("not a login"), /not a GitHub login/);
	assert.throws(() => parseViewerLogin("has_underscore"), /not a GitHub login/);
});

test("hyphenated logins are accepted, but leading/trailing/double hyphens are not", () => {
	assert.equal(parseViewerLogin("bob-beck").login, "bob-beck");
	assert.throws(() => parseViewerLogin("-bob"), /not a GitHub login/);
	assert.throws(() => parseViewerLogin("bob-"), /not a GitHub login/);
	assert.throws(() => parseViewerLogin("a--b"), /not a GitHub login/);
});

test("an unusable viewer file is never accepted", () => {
	assert.equal(isUsableViewer(null), false);
	assert.equal(isUsableViewer({}), false);
	assert.equal(isUsableViewer({ schemaVersion: VIEWER_SCHEMA_VERSION, login: "", fetchedAt: "2026-01-01T00:00:00Z" }), false);
	assert.equal(isUsableViewer({ schemaVersion: 99, login: "x", fetchedAt: "2026-01-01T00:00:00Z" }), false);
	assert.equal(isUsableViewer({ schemaVersion: VIEWER_SCHEMA_VERSION, login: "x", fetchedAt: "nope" }), false);
	assert.equal(isUsableViewer({ schemaVersion: VIEWER_SCHEMA_VERSION, login: "x", fetchedAt: "2026-01-01T00:00:00Z" }), true);
});
