#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { configFromEnv, makeExec } from "./meshctrl.js";
import { policyFromEnv } from "./policy.js";
import { makePluginApi } from "./plugin.js";
import { registerTools } from "./tools.js";

async function main() {
  const cfg = configFromEnv();
  const policy = policyFromEnv();
  const { exec, dispose } = makeExec(cfg);
  const server = new McpServer({ name: "meshcentral-mcp", version: "0.1.0" });
  // Audit log goes to stderr (stdout is the MCP channel). Credentials are never included.
  registerTools(server, { exec, policy, plugin: makePluginApi(cfg), audit: (e) => process.stderr.write(JSON.stringify(e) + "\n") });
  const bye = () => {
    dispose();
    process.exit(0);
  };
  process.on("SIGINT", bye);
  process.on("SIGTERM", bye);
  await server.connect(new StdioServerTransport());
  process.stderr.write(
    `meshcentral-mcp ready: ${cfg.url} as ${cfg.user}; commands=${policy.allowCommands} power=${policy.allowPower} notify=${policy.allowNotify} plugins=${policy.allowPlugins} allowlist=${policy.allowlist.length || "any"}\n`,
  );
}

main().catch((e) => {
  process.stderr.write(`meshcentral-mcp: ${e?.message ?? e}\n`);
  process.exit(1);
});
