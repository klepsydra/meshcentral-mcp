import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerTools, rebootCommand, safeMessage, cancelCommand } from "../dist/tools.js";
import { policyFromEnv, deviceAllowed } from "../dist/policy.js";
import { parseDevices } from "../dist/devices.js";

const DEVICES = [
  { _id: "node//AAA", name: "omen", groupname: "PCs", conn: 0, osdesc: "Microsoft Windows 11 Home" },
  { _id: "node//BBB", name: "ninja", groupname: "VPS", conn: 1, osdesc: "Ubuntu 24.04" },
  { _id: "node//CCC", name: "MacMiniM4Pro", groupname: "PCs", conn: 1, osdesc: "macOS 15" },
  { _id: "node//DDD", name: "dup", groupname: "A", conn: 1, osdesc: "Ubuntu" },
  { _id: "node//EEE", name: "dup", groupname: "B", conn: 1, osdesc: "Ubuntu" },
];

function fakeExec(calls) {
  return async (args) => {
    calls.push(args);
    if (args[0] === "ListDevices") return { stdout: JSON.stringify(DEVICES), stderr: "", code: 0, timedOut: false };
    return { stdout: "ok:" + args[0], stderr: "", code: 0, timedOut: false };
  };
}

async function connect(env) {
  const calls = [];
  const server = new McpServer({ name: "t", version: "0" });
  registerTools(server, { exec: fakeExec(calls), policy: policyFromEnv(env) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = (name, args) => client.callTool({ name, arguments: args });
  return { call, calls, client };
}
const txt = (r) => r.content[0].text;

test("parseDevices maps conn bit 1 to online and detects platform", () => {
  const d = parseDevices(JSON.stringify(DEVICES));
  assert.equal(d[0].online, false);
  assert.equal(d[1].online, true);
  assert.deepEqual(d.map((x) => x.platform).slice(0, 3), ["windows", "linux", "mac"]);
});

test("read tools work and write tools are off by default", async () => {
  const { call, client, calls } = await connect({});
  assert.ok((await client.listTools()).tools.length >= 10);
  assert.match(txt(await call("mesh_list_devices", {})), /omen/);
  const r = await call("mesh_run_command", { device: "ninja", command: "id" });
  assert.equal(r.isError, true);
  assert.match(txt(r), /MESH_MCP_ALLOW_COMMANDS/);
  assert.ok(!calls.some((c) => c[0] === "RunCommand"));
});

test("offline device is refused with a clear reason, nothing is sent", async () => {
  const { call, calls } = await connect({ MESH_MCP_ALLOW_ALL: "1" });
  const r = await call("mesh_graceful_reboot", { device: "omen" });
  assert.equal(r.isError, true);
  assert.match(txt(r), /offline/);
  assert.ok(!calls.some((c) => c[0] === "RunCommand"));
});

test("graceful reboot builds the OS-specific command", async () => {
  const { call, calls } = await connect({ MESH_MCP_ALLOW_POWER: "1" });
  await call("mesh_graceful_reboot", { device: "ninja", delay_seconds: 120, message: "Maint; rm -rf /" });
  const run = calls.find((c) => c[0] === "RunCommand");
  assert.equal(run[run.indexOf("--run") + 1], 'shutdown -r +2 "Maint rm -rf "');
});

test("names resolve case-insensitively; ambiguous names are rejected", async () => {
  const { call } = await connect({ MESH_MCP_ALLOW_COMMANDS: "1" });
  assert.match(txt(await call("mesh_run_command", { device: "MACMINIM4PRO", command: "uptime" })), /ok:RunCommand/);
  const r = await call("mesh_run_command", { device: "dup", command: "id" });
  assert.equal(r.isError, true);
  assert.match(txt(r), /matches 2 devices/);
});

test("allowlist restricts write tools", async () => {
  const { call } = await connect({ MESH_MCP_ALLOW_ALL: "1", MESH_MCP_DEVICE_ALLOWLIST: "mac*" });
  assert.equal((await call("mesh_run_command", { device: "ninja", command: "id" })).isError, true);
  assert.notEqual((await call("mesh_run_command", { device: "MacMiniM4Pro", command: "id" })).isError, true);
});

test("helpers", () => {
  assert.equal(safeMessage('a"b$(c)`d`'), "ab(c)d");
  assert.equal(rebootCommand("windows", 30, "hi").cmd, 'shutdown /r /t 30 /c "hi"');
  assert.equal(cancelCommand("linux"), "shutdown -c");
  assert.equal(deviceAllowed({ allowlist: ["omen"] }, { id: "x", name: "OMEN" }), true);
});
