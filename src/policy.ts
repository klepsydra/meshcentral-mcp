/** Safety policy. Everything that changes a machine is OFF unless explicitly enabled. */

export interface Policy {
  allowCommands: boolean; // run_command
  allowPower: boolean; // power + graceful reboot
  allowNotify: boolean; // message / toast shown to the logged-in user
  allowPlugins: boolean; // plugin actions (can change anything the plugin can)
  allowlist: string[]; // device names / ids / globs that write tools may touch (empty = any)
}

const truthy = (v: string | undefined): boolean => /^(1|true|yes|on)$/i.test((v ?? "").trim());

export function policyFromEnv(env: NodeJS.ProcessEnv = process.env): Policy {
  const all = truthy(env.MESH_MCP_ALLOW_ALL);
  return {
    allowCommands: all || truthy(env.MESH_MCP_ALLOW_COMMANDS),
    allowPower: all || truthy(env.MESH_MCP_ALLOW_POWER),
    allowNotify: all || truthy(env.MESH_MCP_ALLOW_NOTIFY),
    allowPlugins: all || truthy(env.MESH_MCP_ALLOW_PLUGINS),
    allowlist: (env.MESH_MCP_DEVICE_ALLOWLIST ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${esc}$`, "i");
}

/** True when write tools may touch this device. */
export function deviceAllowed(policy: Policy, dev: { id: string; name: string }): boolean {
  if (policy.allowlist.length === 0) return true;
  return policy.allowlist.some((p) => globToRegExp(p).test(dev.name) || p === dev.id);
}

export class PolicyError extends Error {}

export function requireFlag(on: boolean, flag: string, what: string): void {
  if (!on) {
    throw new PolicyError(
      `${what} is disabled. The server operator must set ${flag}=1 (or MESH_MCP_ALLOW_ALL=1) to enable it.`,
    );
  }
}
