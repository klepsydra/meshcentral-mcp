import { createCipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import WebSocket from "ws";
import type { MeshConfig } from "./meshctrl.js";

/** What the plugin tools need from MeshCentral. Injectable so tests need no server. */
export interface PluginApi {
  /** Send one control.ashx message; resolve with the first reply whose `action` matches (or any reply tagged with the same responseid). */
  wsCall(msg: Record<string, unknown>, replyAction: string, timeoutMs?: number): Promise<any>;
  /** Authenticated HTTP request to the server (plugin admin pages / plugin endpoints). */
  http(path: string, init?: { method?: string; body?: string; contentType?: string }): Promise<{ status: number; body: string }>;
}

/** Same format as meshctrl.js: AES-256-GCM, iv|tag|data, base64 with + -> @ and / -> $. */
export function encodeCookie(o: Record<string, unknown>, keyHex: string): string {
  const key = Buffer.from(keyHex.trim(), "hex").subarray(0, 32);
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(JSON.stringify({ ...o, time: Math.floor(Date.now() / 1000) }), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString("base64").replace(/\+/g, "@").replace(/\//g, "$");
}

function loadKey(cfg: MeshConfig): string {
  if (cfg.loginKey) return cfg.loginKey;
  if (cfg.loginKeyFile) return readFileSync(cfg.loginKeyFile, "utf8").replace(/\s+/g, "");
  throw new Error("Plugin tools need MESHCENTRAL_LOGIN_KEY_FILE or MESHCENTRAL_LOGIN_KEY (password login is not supported for plugins).");
}

const domainId = (cfg: MeshConfig) => cfg.domain ?? "";

export function makePluginApi(cfg: MeshConfig): PluginApi {
  const userId = `user/${domainId(cfg)}/${cfg.user.toLowerCase()}`;
  const httpBase = cfg.url.replace(/^ws/i, "http").replace(/\/+$/, "");
  const wsBase = cfg.url.replace(/^http/i, "ws").replace(/\/+$/, "");
  let session: string | undefined;

  const wsCall: PluginApi["wsCall"] = (msg, replyAction, timeoutMs = 30_000) =>
    new Promise((resolve, reject) => {
      const auth = encodeCookie({ userid: userId, domainid: domainId(cfg) }, loadKey(cfg));
      const ws = new WebSocket(`${wsBase}/control.ashx?auth=${auth}`);
      const responseid = `mcp-${randomBytes(4).toString("hex")}`;
      const done = (fn: () => void) => { clearTimeout(timer); try { ws.close(); } catch {} fn(); };
      const timer = setTimeout(() => done(() => reject(new Error(`No "${replyAction}" reply from MeshCentral within ${timeoutMs / 1000}s.`))), timeoutMs);
      ws.on("open", () => ws.send(JSON.stringify({ ...msg, responseid })));
      ws.on("error", (e) => done(() => reject(e)));
      ws.on("message", (raw) => {
        let m: any; try { m = JSON.parse(raw.toString()); } catch { return; }
        if (m.responseid === responseid || m.action === replyAction) done(() => resolve(m));
      });
    });

  const http: PluginApi["http"] = async (path, init = {}) => {
    if (!session) {
      const login = encodeCookie({ u: userId, a: 3 }, loadKey(cfg));
      const r = await fetch(`${httpBase}/?login=${login}`, { redirect: "manual" });
      const set = (r.headers as any).getSetCookie?.() as string[] | undefined;
      session = (set ?? []).map((c) => c.split(";")[0]).join("; ");
      if (!session) throw new Error("MeshCentral did not return a web session (login cookie rejected: check the login key and user).");
    }
    const r = await fetch(`${httpBase}${path}`, {
      method: init.method ?? "GET",
      headers: { cookie: session, ...(init.body ? { "content-type": init.contentType ?? "application/json" } : {}) },
      body: init.body,
      redirect: "manual",
    });
    return { status: r.status, body: await r.text() };
  };

  return { wsCall, http };
}
