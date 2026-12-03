import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
}

export type Exec = (args: string[], timeoutMs: number) => Promise<ExecResult>;

export interface MeshConfig {
  url: string; // wss://mesh.example.com
  user: string;
  loginKeyFile?: string; // preferred: file with the hex login key (Account > Security > Login Token... or `--logintokenkey`)
  loginKey?: string; // hex login key (written to a private temp file, never put on the command line)
  password?: string; // fallback, visible in `ps` while a call runs: prefer a login key file
  token?: string; // 2FA token
  domain?: string;
  meshctrlPath?: string;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): MeshConfig {
  const url = env.MESHCENTRAL_URL;
  const user = env.MESHCENTRAL_USER;
  if (!url || !user) {
    throw new Error("Set MESHCENTRAL_URL (e.g. wss://mesh.example.com) and MESHCENTRAL_USER, plus MESHCENTRAL_LOGIN_KEY_FILE (recommended), MESHCENTRAL_LOGIN_KEY or MESHCENTRAL_PASSWORD.");
  }
  if (!env.MESHCENTRAL_LOGIN_KEY_FILE && !env.MESHCENTRAL_LOGIN_KEY && !env.MESHCENTRAL_PASSWORD) {
    throw new Error("No credentials: set MESHCENTRAL_LOGIN_KEY_FILE (recommended), MESHCENTRAL_LOGIN_KEY or MESHCENTRAL_PASSWORD.");
  }
  return {
    url,
    user,
    loginKeyFile: env.MESHCENTRAL_LOGIN_KEY_FILE,
    loginKey: env.MESHCENTRAL_LOGIN_KEY,
    password: env.MESHCENTRAL_PASSWORD,
    token: env.MESHCENTRAL_TOKEN,
    domain: env.MESHCENTRAL_DOMAIN,
    meshctrlPath: env.MESHCTRL_PATH,
  };
}

export function resolveMeshctrl(explicit?: string): string {
  if (explicit) return explicit;
  const require = createRequire(import.meta.url);
  return join(dirname(require.resolve("meshcentral/package.json")), "meshctrl.js");
}

/** Builds the connection arguments. Secrets only ever go through a 0600 file, except --loginpass. */
export function authArgs(cfg: MeshConfig, keyFile?: string): string[] {
  const a = ["--url", cfg.url, "--loginuser", cfg.user];
  if (keyFile) a.push("--loginkeyfile", keyFile);
  else if (cfg.password) a.push("--loginpass", cfg.password);
  if (cfg.token) a.push("--logintoken", cfg.token);
  if (cfg.domain) a.push("--logindomain", cfg.domain);
  return a;
}

/** Real executor: spawns meshctrl.js (no shell, so arguments can never be interpreted as shell syntax). */
export function makeExec(cfg: MeshConfig): { exec: Exec; dispose: () => void } {
  const script = resolveMeshctrl(cfg.meshctrlPath);
  let dir: string | undefined;
  let keyFile = cfg.loginKeyFile;
  if (!keyFile && cfg.loginKey) {
    dir = mkdtempSync(join(tmpdir(), "meshmcp-"));
    chmodSync(dir, 0o700);
    keyFile = join(dir, "login.key");
    writeFileSync(keyFile, cfg.loginKey.trim(), { mode: 0o600 });
  }
  const exec: Exec = (args, timeoutMs) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [script, ...args, ...authArgs(cfg, keyFile)], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ stdout, stderr, code, timedOut });
      });
      child.on("error", (e) => {
        clearTimeout(timer);
        resolve({ stdout, stderr: stderr + String(e), code: -1, timedOut });
      });
    });
  return { exec, dispose: () => dir && rmSync(dir, { recursive: true, force: true }) };
}
