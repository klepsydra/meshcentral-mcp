import type { Exec } from "./meshctrl.js";

export interface Device {
  id: string;
  name: string;
  group?: string;
  online: boolean;
  os: string;
  ip?: string;
  user?: string;
  power?: number;
  platform: "windows" | "linux" | "mac" | "other";
}

/** MeshCentral `conn` is a bit field: 1 = agent, 2 = CIRA, 4 = AMT relay, 8 = relay, 16 = MQTT. */
export function parseDevices(json: string): Device[] {
  let raw: any;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error(`Unexpected meshctrl output (not JSON): ${json.slice(0, 200)}`);
  }
  if (!Array.isArray(raw)) throw new Error("Unexpected meshctrl output: expected a JSON array");
  return raw.map((d: any): Device => {
    const os = String(d.osdesc ?? "");
    const lower = os.toLowerCase();
    const platform = lower.includes("windows")
      ? "windows"
      : /mac|darwin/.test(lower)
        ? "mac"
        : /linux|ubuntu|debian|fedora|centos|raspbian|red hat|arch/.test(lower)
          ? "linux"
          : "other";
    return {
      id: String(d._id),
      name: String(d.name ?? ""),
      group: d.groupname ?? undefined,
      online: ((d.conn ?? 0) & 1) === 1,
      os,
      ip: d.ip ?? undefined,
      user: Array.isArray(d.users) && d.users.length ? d.users.join(", ") : undefined,
      power: typeof d.pwr === "number" ? d.pwr : undefined,
      platform,
    };
  });
}

export async function listDevices(exec: Exec, extra: string[] = []): Promise<Device[]> {
  const r = await exec(["ListDevices", "--json", ...extra], 60_000);
  if (r.timedOut) throw new Error("MeshCentral did not answer within 60s");
  if (r.code !== 0 && !r.stdout.trim()) throw new Error(`meshctrl failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  return parseDevices(r.stdout);
}

/** Accepts a node id (node//...) or a device name (case-insensitive, must match exactly one). */
export async function resolveDevice(exec: Exec, ref: string): Promise<Device> {
  const all = await listDevices(exec);
  const byId = all.find((d) => d.id === ref || d.id.endsWith(`//${ref}`));
  if (byId) return byId;
  const exact = all.filter((d) => d.name.toLowerCase() === ref.toLowerCase());
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new Error(`"${ref}" matches ${exact.length} devices (${exact.map((d) => `${d.name} in ${d.group}`).join("; ")}). Use the node id.`);
  }
  const partial = all.filter((d) => d.name.toLowerCase().includes(ref.toLowerCase()));
  if (partial.length) throw new Error(`No device named "${ref}". Did you mean: ${partial.slice(0, 5).map((d) => d.name).join(", ")}?`);
  throw new Error(`No device matches "${ref}".`);
}
