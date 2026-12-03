#!/usr/bin/env node
// Sample MCP client: starts the server over stdio, lists its tools, lists your devices,
// and (only with --reboot <device>) schedules a graceful reboot, then cancels it.
//
//   export MESHCENTRAL_URL=wss://mesh.example.com
//   export MESHCENTRAL_USER=you
//   export MESHCENTRAL_LOGIN_KEY_FILE=$HOME/.meshcentral-login.key
//   node examples/sample-client.mjs                  # read-only
//   MESH_MCP_ALLOW_POWER=1 node examples/sample-client.mjs --reboot my-pc
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const server = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const transport = new StdioClientTransport({ command: process.execPath, args: [server], env: { ...process.env }, stderr: "inherit" });
const client = new Client({ name: "meshcentral-mcp-sample", version: "0.1.0" });
await client.connect(transport);

const text = (r) => r.content.map((c) => c.text).join("\n");

console.log("Tools:", (await client.listTools()).tools.map((t) => t.name).join(", "));
const devices = JSON.parse(text(await client.callTool({ name: "mesh_list_devices", arguments: {} })));
console.table(devices.map((d) => ({ name: d.name, group: d.group, online: d.online, os: d.os.slice(0, 40) })));

const i = process.argv.indexOf("--reboot");
if (i > 0) {
  const device = process.argv[i + 1];
  const r = await client.callTool({ name: "mesh_graceful_reboot", arguments: { device, delay_seconds: 120, message: "Test reboot from the sample client" } });
  console.log(text(r));
  if (!r.isError) {
    console.log("Cancelling the test reboot...");
    console.log(text(await client.callTool({ name: "mesh_cancel_reboot", arguments: { device } })));
  }
}
await client.close();
