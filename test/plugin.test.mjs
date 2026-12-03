import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerTools } from "../dist/tools.js";
import { policyFromEnv } from "../dist/policy.js";
import { encodeCookie } from "../dist/plugin.js";
import { createDecipheriv } from "node:crypto";

const DEV = [{ _id: "node//BBB", name: "ninja", groupname: "VPS", conn: 1, osdesc: "Ubuntu 24.04" }];
async function connect(env) {
  const wsCalls = [], httpCalls = [];
  const plugin = {
    wsCall: async (m, a) => { wsCalls.push([m, a]); return { action: a, ok: true }; },
    http: async (p, i) => { httpCalls.push([p, i]); return { status: 200, body: "{}" }; },
  };
  const exec = async () => ({ stdout: JSON.stringify(DEV), stderr: "", code: 0, timedOut: false });
  const server = new McpServer({ name: "t", version: "0" });
  registerTools(server, { exec, plugin, policy: policyFromEnv(env) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { call: (name, args) => client.callTool({ name, arguments: args }), wsCalls, httpCalls };
}

test("plugin writes are blocked by default", async () => {
  const { call, wsCalls, httpCalls } = await connect({});
  assert.equal((await call("mesh_plugin_action", { plugin: "x", pluginaction: "y" })).isError, true);
  assert.equal((await call("mesh_plugin_http", { plugin: "x" })).isError, true);
  assert.equal(wsCalls.length + httpCalls.length, 0);
});

test("plugin action builds the generic message and routes to a device", async () => {
  const { call, wsCalls } = await connect({ MESH_MCP_ALLOW_PLUGINS: "1" });
  await call("mesh_plugin_action", { plugin: "fleetgrep", pluginaction: "search", args: { q: "a" }, device: "ninja" });
  const [m] = wsCalls[0];
  assert.deepEqual([m.action, m.plugin, m.pluginaction, m.q, m.nodeid, m.routeToNode], ["plugin", "fleetgrep", "search", "a", "node//BBB", true]);
});

test("plugin http goes to pluginadmin.ashx and list works without the flag", async () => {
  const { call, httpCalls, wsCalls } = await connect({ MESH_MCP_ALLOW_ALL: "1" });
  await call("mesh_plugin_http", { plugin: "fleetgrep", method: "POST", query: { a: "1" }, body: { k: 1 } });
  assert.equal(httpCalls[0][0], "/pluginadmin.ashx?pin=fleetgrep&a=1");
  assert.equal(httpCalls[0][1].body, '{"k":1}');
  const l = await connect({});
  await l.call("mesh_list_plugins", {});
  assert.equal(l.wsCalls[0][0].action, "plugins");
});

test("payload_field posts a form with the JSON text", async () => {
  const { call, httpCalls } = await connect({ MESH_MCP_ALLOW_PLUGINS: "1" });
  await call("mesh_plugin_http", { plugin: "fleetgrep", method: "POST", query: { api: "search" }, body: { globs: "*.log" }, payload_field: "payload" });
  assert.equal(httpCalls[0][1].contentType, "application/x-www-form-urlencoded");
  assert.equal(new URLSearchParams(httpCalls[0][1].body).get("payload"), '{"globs":"*.log"}');
});

test("fleetgrep shortcuts hit the right api names and need the flag", async () => {
  const off = await connect({});
  assert.equal((await off.call("fleetgrep_nodes", {})).isError, true);
  const { call, httpCalls } = await connect({ MESH_MCP_ALLOW_PLUGINS: "1" });
  await call("fleetgrep_nodes", {});
  await call("fleetgrep_job", { id: "abc" });
  await call("fleetgrep_search", { query: "needle", globs: ["/tmp/*.log"], regex: true });
  await call("fleetgrep_delete_job", { id: "abc" });
  assert.equal(httpCalls[0][0], "/pluginadmin.ashx?pin=fleetgrep&api=nodes");
  assert.equal(httpCalls[1][0], "/pluginadmin.ashx?pin=fleetgrep&api=job&id=abc");
  assert.equal(httpCalls[2][0], "/pluginadmin.ashx?pin=fleetgrep&api=start");
  const sent = JSON.parse(new URLSearchParams(httpCalls[2][1].body).get("payload"));
  assert.deepEqual([sent.query, sent.regex, sent.globs[0]], ["needle", true, "/tmp/*.log"]);
  assert.equal(httpCalls[3][0], "/pluginadmin.ashx?pin=fleetgrep&api=delete");
});

test("cookie matches MeshCentral's format (decodes with the same key)", () => {
  const keyHex = "ab".repeat(80);
  const c = encodeCookie({ u: "user//me", a: 3 }, keyHex).replace(/@/g, "+").replace(/\$/g, "/");
  const buf = Buffer.from(c, "base64");
  const d = createDecipheriv("aes-256-gcm", Buffer.from(keyHex, "hex").subarray(0, 32), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  const o = JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString());
  assert.equal(o.u, "user//me");
  assert.ok(o.time > 0);
});
