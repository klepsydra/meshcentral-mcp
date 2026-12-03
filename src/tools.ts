import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Device, listDevices, resolveDevice } from "./devices.js";
import type { Exec } from "./meshctrl.js";
import type { PluginApi } from "./plugin.js";
import { Policy, PolicyError, deviceAllowed, requireFlag } from "./policy.js";

const MAX_OUT = 20_000;
const SHORT_REPLY_MS = 20_000;

export interface Deps {
  exec: Exec;
  policy: Policy;
  plugin?: PluginApi;
  audit?: (entry: Record<string, unknown>) => void;
}

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });
const json = (v: unknown) => text(JSON.stringify(v, null, 2));
const clip = (s: string) => (s.length > MAX_OUT ? s.slice(0, MAX_OUT) + `\n…[truncated ${s.length - MAX_OUT} chars]` : s);

/** Message text that ends up inside a shell command: allow only plain characters. */
export function safeMessage(m: string): string {
  return m.replace(/[^A-Za-z0-9 .,:?()_\-]/g, "").slice(0, 200);
}

/** The OS-appropriate graceful reboot / cancel commands (all inputs are validated numbers or sanitised text). */
export function rebootCommand(platform: Device["platform"], delaySeconds: number, message: string): { cmd: string; powershell: boolean } {
  const secs = Math.max(0, Math.min(3600, Math.floor(delaySeconds)));
  const msg = safeMessage(message);
  if (platform === "windows") return { cmd: `shutdown /r /t ${secs} /c "${msg}"`, powershell: false };
  const mins = Math.max(0, Math.ceil(secs / 60));
  return { cmd: `shutdown -r +${mins} "${msg}"`, powershell: false };
}

export function cancelCommand(platform: Device["platform"]): string {
  return platform === "windows" ? "shutdown /a" : "shutdown -c";
}

export function registerTools(server: McpServer, deps: Deps): void {
  const { exec, policy } = deps;
  const audit = (tool: string, device: Device | undefined, extra: Record<string, unknown> = {}) =>
    deps.audit?.({ ts: new Date().toISOString(), tool, device: device ? { id: device.id, name: device.name } : undefined, ...extra });

  const guard = async (ref: string, flag: boolean, flagName: string, what: string, needOnline = true): Promise<Device> => {
    requireFlag(flag, flagName, what);
    const dev = await resolveDevice(exec, ref);
    if (!deviceAllowed(policy, dev)) throw new PolicyError(`${dev.name} is not in MESH_MCP_DEVICE_ALLOWLIST.`);
    if (needOnline && !dev.online) {
      throw new Error(`${dev.name} is offline in MeshCentral (agent not connected), so the request cannot be delivered.`);
    }
    return dev;
  };

  const wrap = <A>(fn: (a: A) => Promise<ReturnType<typeof text>>) => async (a: A) => {
    try {
      return await fn(a);
    } catch (e: any) {
      return text(e?.message ?? String(e), true);
    }
  };

  server.registerTool(
    "mesh_server_info",
    { title: "MeshCentral server info", description: "Version and settings of the connected MeshCentral server.", inputSchema: {}, annotations: { readOnlyHint: true } },
    wrap(async () => {
      const r = await exec(["ServerInfo", "--json"], 30_000);
      return text(clip(r.stdout.trim() || r.stderr.trim()));
    }),
  );

  server.registerTool(
    "mesh_list_device_groups",
    { title: "List device groups", description: "List MeshCentral device groups (meshes) the account can see.", inputSchema: {}, annotations: { readOnlyHint: true } },
    wrap(async () => {
      const r = await exec(["ListDeviceGroups", "--json"], 30_000);
      return text(clip(r.stdout.trim() || r.stderr.trim()));
    }),
  );

  server.registerTool(
    "mesh_list_devices",
    {
      title: "List devices",
      description: "List devices with id, name, group, online state (agent connected), OS and logged-in user. Optional MeshCentral filter such as 'omen', 'g:PCs', 'os:windows', 'tag:prod'.",
      inputSchema: {
        filter: z.string().optional().describe("MeshCentral filter string"),
        group: z.string().optional().describe("Device group name"),
        online_only: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    wrap(async ({ filter, group, online_only }: { filter?: string; group?: string; online_only?: boolean }) => {
      const extra: string[] = [];
      if (filter) extra.push("--filter", filter);
      if (group) extra.push("--group", group);
      let devs = await listDevices(exec, extra);
      if (online_only) devs = devs.filter((d) => d.online);
      return json(devs.map(({ platform, ...d }) => ({ ...d, platform })));
    }),
  );

  server.registerTool(
    "mesh_device_info",
    {
      title: "Device details",
      description: "Detailed information about one device (accepts a name or node id).",
      inputSchema: { device: z.string().describe("Device name or node id") },
      annotations: { readOnlyHint: true },
    },
    wrap(async ({ device }: { device: string }) => {
      const dev = await resolveDevice(exec, device);
      const r = await exec(["DeviceInfo", "--id", dev.id, "--json"], 30_000);
      return text(clip(r.stdout.trim() || r.stderr.trim()));
    }),
  );

  server.registerTool(
    "mesh_run_command",
    {
      title: "Run command on a device",
      description: "Run a shell command through the MeshCentral agent and return its output. Needs MESH_MCP_ALLOW_COMMANDS=1. The agent usually runs as root/SYSTEM, so treat this as full control of the machine.",
      inputSchema: {
        device: z.string(),
        command: z.string().min(1).max(4000),
        powershell: z.boolean().optional().describe("Windows only: run in PowerShell"),
        run_as_user: z.boolean().optional().describe("Try to run as the logged-in user"),
        timeout_seconds: z.number().int().min(1).max(300).optional(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    wrap(async (a: { device: string; command: string; powershell?: boolean; run_as_user?: boolean; timeout_seconds?: number }) => {
      const dev = await guard(a.device, policy.allowCommands, "MESH_MCP_ALLOW_COMMANDS", "Running commands");
      audit("mesh_run_command", dev, { command: a.command });
      const args = ["RunCommand", "--id", dev.id, "--run", a.command, "--reply"];
      if (a.powershell) args.push("--powershell");
      if (a.run_as_user) args.push("--runasuser");
      const r = await exec(args, (a.timeout_seconds ?? 60) * 1000);
      if (r.timedOut) return text(`Timed out after ${a.timeout_seconds ?? 60}s. The command may still be running on ${dev.name}.`, true);
      return text(clip(r.stdout.trim() || r.stderr.trim() || "(no output)"));
    }),
  );

  server.registerTool(
    "mesh_graceful_reboot",
    {
      title: "Gracefully reboot a device",
      description: "Schedule an OS-level graceful reboot (Windows: shutdown /r, Linux/macOS: shutdown -r) with a delay so logged-in users get a warning and apps can close. Needs MESH_MCP_ALLOW_POWER=1. Use mesh_cancel_reboot to abort during the delay.",
      inputSchema: {
        device: z.string(),
        delay_seconds: z.number().int().min(0).max(3600).default(60),
        message: z.string().max(200).default("Reboot requested via MeshCentral"),
      },
      annotations: { destructiveHint: true },
    },
    wrap(async (a: { device: string; delay_seconds: number; message: string }) => {
      const dev = await guard(a.device, policy.allowPower, "MESH_MCP_ALLOW_POWER", "Rebooting");
      if (dev.platform === "other") throw new Error(`Unknown OS "${dev.os}" for ${dev.name}; use mesh_run_command with the right command instead.`);
      const { cmd } = rebootCommand(dev.platform, a.delay_seconds, a.message);
      audit("mesh_graceful_reboot", dev, { cmd });
      // `shutdown` prints nothing on success, so do not wait for a reply for long.
      const r = await exec(["RunCommand", "--id", dev.id, "--run", cmd, "--reply"], SHORT_REPLY_MS);
      const out = r.stdout.trim() || r.stderr.trim();
      return text(
        `Reboot of ${dev.name} requested, due in ${a.delay_seconds}s (command sent: ${cmd}).` +
          (out ? `\nDevice said: ${clip(out)}` : r.timedOut ? "\nNo output within 20s, which is normal for shutdown; check the device afterwards." : ""),
      );
    }),
  );

  server.registerTool(
    "mesh_cancel_reboot",
    {
      title: "Cancel a scheduled reboot",
      description: "Abort a pending shutdown/reboot started by mesh_graceful_reboot. Needs MESH_MCP_ALLOW_POWER=1.",
      inputSchema: { device: z.string() },
      annotations: { destructiveHint: false },
    },
    wrap(async ({ device }: { device: string }) => {
      const dev = await guard(device, policy.allowPower, "MESH_MCP_ALLOW_POWER", "Cancelling a reboot");
      audit("mesh_cancel_reboot", dev);
      const r = await exec(["RunCommand", "--id", dev.id, "--run", cancelCommand(dev.platform), "--reply"], SHORT_REPLY_MS);
      return text(clip(r.stdout.trim() || r.stderr.trim() || "Cancel request sent (no output is normal)."));
    }),
  );

  server.registerTool(
    "mesh_power",
    {
      title: "Power action (agent-level)",
      description: "Wake, sleep, hard reset or power off through MeshCentral's own power function (wake works on offline devices via a peer on the same LAN; reset/off are NOT graceful). Prefer mesh_graceful_reboot. Needs MESH_MCP_ALLOW_POWER=1.",
      inputSchema: { device: z.string(), action: z.enum(["wake", "sleep", "reset", "off"]) },
      annotations: { destructiveHint: true },
    },
    wrap(async ({ device, action }: { device: string; action: "wake" | "sleep" | "reset" | "off" }) => {
      const dev = await guard(device, policy.allowPower, "MESH_MCP_ALLOW_POWER", "Power actions", action !== "wake");
      audit("mesh_power", dev, { action });
      const r = await exec(["DevicePower", `--${action}`, "--id", dev.id], 90_000);
      return text(clip(r.stdout.trim() || r.stderr.trim() || `${action} sent to ${dev.name}.`));
    }),
  );

  const notify = (kind: "DeviceMessage" | "DeviceToast", name: string, title: string, description: string) =>
    server.registerTool(
      name,
      {
        title,
        description,
        inputSchema: { device: z.string(), message: z.string().min(1).max(500), title: z.string().max(80).optional() },
        annotations: { destructiveHint: false },
      },
      wrap(async (a: { device: string; message: string; title?: string }) => {
        const dev = await guard(a.device, policy.allowNotify, "MESH_MCP_ALLOW_NOTIFY", "Showing messages");
        audit(name, dev, { message: a.message });
        const args = [kind, "--id", dev.id, "--msg", a.message];
        if (a.title) args.push("--title", a.title);
        const r = await exec(args, 30_000);
        return text(clip(r.stdout.trim() || r.stderr.trim() || `Sent to ${dev.name}.`));
      }),
    );
  notify("DeviceMessage", "mesh_device_message", "Message box on device", "Show a message box to whoever is logged in on the device. Needs MESH_MCP_ALLOW_NOTIFY=1.");
  notify("DeviceToast", "mesh_device_toast", "Toast on device", "Show a toast notification on the device. Needs MESH_MCP_ALLOW_NOTIFY=1.");

  // ---- plugins -------------------------------------------------------------
  const needPlugin = (): PluginApi => {
    if (!deps.plugin) throw new Error("Plugin support is not configured (needs a login key).");
    return deps.plugin;
  };

  server.registerTool(
    "mesh_list_plugins",
    {
      description: "List the plugins installed on the MeshCentral server (needs a full-admin account). Read-only.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    wrap(async () => {
      const r = await needPlugin().wsCall({ action: "plugins" }, "updatePluginList");
      return json(r.list ?? r.plugins ?? r);
    }),
  );

  server.registerTool(
    "mesh_plugin_action",
    {
      description:
        "Call a plugin through MeshCentral's generic plugin channel ({action:'plugin', plugin, pluginaction, ...}), the same path a plugin's own web UI uses. Set node_id to route the call to that device's agent. Needs MESH_MCP_ALLOW_PLUGINS=1. Works with any plugin; see the plugin's docs for its pluginaction names.",
      inputSchema: {
        plugin: z.string().min(1).describe("Plugin short name, e.g. fleetgrep"),
        pluginaction: z.string().min(1),
        args: z.record(z.any()).optional().describe("Extra fields merged into the message"),
        device: z.string().optional().describe("Route to this device's agent (name or id)"),
        reply_action: z.string().optional().describe("Action name of the expected reply (default: the plugin's own name)"),
        timeout_seconds: z.number().int().min(1).max(120).optional(),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    wrap(async (a: { plugin: string; pluginaction: string; args?: Record<string, unknown>; device?: string; reply_action?: string; timeout_seconds?: number }) => {
      requireFlag(policy.allowPlugins, "MESH_MCP_ALLOW_PLUGINS", "Plugin actions");
      const msg: Record<string, unknown> = { ...(a.args ?? {}), action: "plugin", plugin: a.plugin, pluginaction: a.pluginaction };
      let dev: Device | undefined;
      if (a.device) {
        dev = await guard(a.device, policy.allowPlugins, "MESH_MCP_ALLOW_PLUGINS", "Plugin actions");
        msg.nodeid = dev.id;
        msg.routeToNode = true;
      }
      audit("mesh_plugin_action", dev, { plugin: a.plugin, pluginaction: a.pluginaction });
      const r = await needPlugin().wsCall(msg, a.reply_action ?? a.plugin, (a.timeout_seconds ?? 30) * 1000);
      return text(clip(JSON.stringify(r, null, 2)));
    }),
  );

  server.registerTool(
    "mesh_plugin_http",
    {
      description:
        "Call a plugin's admin web endpoint (/pluginadmin.ashx?pin=<plugin>) as the configured admin. GET reads the plugin's admin page/API, POST sends it a JSON body. Needs MESH_MCP_ALLOW_PLUGINS=1 (GET is read-only but still gated, because plugin pages can have side effects). Use for plugins like fleetgrep whose API lives on that endpoint.",
      inputSchema: {
        plugin: z.string().regex(/^[A-Za-z0-9_-]+$/),
        method: z.enum(["GET", "POST"]).optional(),
        query: z.record(z.string()).optional().describe("Extra query-string parameters"),
        body: z.any().optional().describe("Body for POST (JSON)"),
        payload_field: z.string().regex(/^[A-Za-z0-9_]+$/).optional().describe("Send the body as a form field of this name holding the JSON text (fleetgrep uses 'payload')"),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    wrap(async (a: { plugin: string; method?: "GET" | "POST"; query?: Record<string, string>; body?: unknown; payload_field?: string }) => {
      requireFlag(policy.allowPlugins, "MESH_MCP_ALLOW_PLUGINS", "Plugin actions");
      const qs = new URLSearchParams({ pin: a.plugin, ...(a.query ?? {}) });
      audit("mesh_plugin_http", undefined, { plugin: a.plugin, method: a.method ?? "GET" });
      const r = await needPlugin().http(`/pluginadmin.ashx?${qs}`,
        a.method === "POST"
          ? a.payload_field
            ? { method: "POST", body: new URLSearchParams({ [a.payload_field]: JSON.stringify(a.body ?? {}) }).toString(), contentType: "application/x-www-form-urlencoded" }
            : { method: "POST", body: JSON.stringify(a.body ?? {}) }
          : {},
      );
      return text(clip(`HTTP ${r.status}\n${r.body}`), r.status >= 400);
    }),
  );

  // ---- fleetgrep shortcuts (https://github.com/klepsydra/meshcentral-mcp: wraps the fleetgrep plugin's admin API) ----
  const fg = async (method: "GET" | "POST", api: string, extra: Record<string, string> = {}, body?: unknown) => {
    requireFlag(policy.allowPlugins, "MESH_MCP_ALLOW_PLUGINS", "Fleetgrep");
    const qs = new URLSearchParams({ pin: "fleetgrep", api, ...extra });
    audit(`fleetgrep_${api}`, undefined, { method });
    const init = method === "POST"
      ? { method, body: new URLSearchParams({ payload: JSON.stringify(body ?? {}) }).toString(), contentType: "application/x-www-form-urlencoded" }
      : {};
    const r = await needPlugin().http(`/pluginadmin.ashx?${qs}`, init);
    return text(clip(`HTTP ${r.status}\n${r.body}`), r.status >= 400);
  };
  const ro = { readOnlyHint: true, openWorldHint: true };

  server.registerTool("fleetgrep_nodes", { description: "Fleetgrep: list the nodes the fleet-wide search can reach. Needs MESH_MCP_ALLOW_PLUGINS=1.", inputSchema: {}, annotations: ro }, wrap(async () => fg("GET", "nodes")));
  server.registerTool("fleetgrep_settings", { description: "Fleetgrep: show which nodes are enabled for searching.", inputSchema: {}, annotations: ro }, wrap(async () => fg("GET", "settings")));
  server.registerTool("fleetgrep_jobs", { description: "Fleetgrep: list recent search jobs.", inputSchema: {}, annotations: ro }, wrap(async () => fg("GET", "jobs")));
  server.registerTool(
    "fleetgrep_job",
    { description: "Fleetgrep: status and results of one search job.", inputSchema: { id: z.string().regex(/^[A-Za-z0-9_-]+$/) }, annotations: ro },
    wrap(async (a: { id: string }) => fg("GET", "job", { id: a.id })),
  );
  server.registerTool(
    "fleetgrep_set_enabled",
    { description: "Fleetgrep: choose which nodes are searched by default (replaces the enabled list).", inputSchema: { enabled: z.array(z.string()) }, annotations: { destructiveHint: true } },
    wrap(async (a: { enabled: string[] }) => fg("POST", "settings", {}, { enabled: a.enabled })),
  );
  server.registerTool(
    "fleetgrep_search",
    {
      description: "Fleetgrep: start a fleet-wide text/regex search over files matching globs on the enabled (or given) nodes. Returns a job to poll with fleetgrep_job. reveal=true shows matched text in results (may expose secrets).",
      inputSchema: {
        query: z.string().min(1).max(500),
        globs: z.array(z.string()).optional().describe("File globs, e.g. ['/var/log/*.log']"),
        hosts: z.array(z.string()).optional().describe("Node names; default: the enabled nodes"),
        regex: z.boolean().optional(),
        icase: z.boolean().optional(),
        reveal: z.boolean().optional(),
      },
      annotations: { openWorldHint: true },
    },
    wrap(async (a: { query: string; globs?: string[]; hosts?: string[]; regex?: boolean; icase?: boolean; reveal?: boolean }) =>
      fg("POST", "start", {}, { query: a.query, globs: a.globs ?? [], hosts: a.hosts, regex: !!a.regex, icase: !!a.icase, reveal: !!a.reveal })),
  );
  server.registerTool(
    "fleetgrep_delete_job",
    { description: "Fleetgrep: delete a finished search job.", inputSchema: { id: z.string().regex(/^[A-Za-z0-9_-]+$/) }, annotations: { destructiveHint: true } },
    wrap(async (a: { id: string }) => fg("POST", "delete", {}, { id: a.id })),
  );
}
