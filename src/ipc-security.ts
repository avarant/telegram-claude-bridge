import crypto from "crypto";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

/**
 * Security helpers for the localhost IPC server and the bridge's own
 * permission rules. State lives in ~/.config/telegram-claude-bridge (mode 700).
 */

export const STATE_DIR = path.join(os.homedir(), ".config", "telegram-claude-bridge");
export const TOKEN_PATH = path.join(STATE_DIR, "ipc-token");
/** "X-Bridge-Token: <token>" — for `curl -H @file`, keeping the token out of argv. */
export const HEADER_PATH = path.join(STATE_DIR, "ipc-header");
export const PERMISSIONS_PATH = path.join(STATE_DIR, "permissions.json");

/** Largest IPC request body accepted (hook payloads include full tool input). */
export const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * Tools that can never be "Always" allowed. They run arbitrary code or change
 * files, so whoever controls the chat account would get a silent shell. An
 * "Always" tap on one of these is downgraded to "Session", and such entries in
 * the permissions file are ignored.
 */
export const NEVER_ALWAYS = new Set(["Bash", "Write", "Edit", "NotebookEdit", "Agent", "MultiEdit"]);

function ensureStateDir(): void {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(STATE_DIR, 0o700);
}

/**
 * Shared secret that every IPC caller must send as X-Bridge-Token. It persists
 * across restarts so systemd timers and scripts can read it from TOKEN_PATH.
 */
export function loadOrCreateToken(): string {
  ensureStateDir();
  let token = "";
  try {
    token = fs.readFileSync(TOKEN_PATH, "utf-8").trim();
  } catch {
    // missing — create below
  }
  if (token.length < 32) {
    token = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(TOKEN_PATH, token + "\n", { mode: 0o600 });
  }
  fs.writeFileSync(HEADER_PATH, `X-Bridge-Token: ${token}\n`, { mode: 0o600 });
  fs.chmodSync(TOKEN_PATH, 0o600);
  fs.chmodSync(HEADER_PATH, 0o600);
  return token;
}

/**
 * Rejects requests that lack the token or carry a foreign Host header. The
 * token stops browser CSRF (a custom header forces a CORS preflight, which this
 * server never answers) and other local users; the Host check also stops DNS
 * rebinding.
 */
export function isAuthorizedRequest(req: http.IncomingMessage, token: string, port: number): boolean {
  const host = (req.headers.host || "").toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false;
  const given = req.headers["x-bridge-token"];
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Bridge-only always-allow rules (kept separate from ~/.claude settings). */
export function loadAllowRules(): string[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(PERMISSIONS_PATH, "utf-8"));
    const allow = Array.isArray(parsed?.allow) ? parsed.allow : [];
    return allow.filter((t: unknown): t is string => typeof t === "string" && !NEVER_ALWAYS.has(t));
  } catch {
    return [];
  }
}

export function saveAllowRule(toolName: string): void {
  if (NEVER_ALWAYS.has(toolName)) return;
  const rules = loadAllowRules();
  if (rules.includes(toolName)) return;
  rules.push(toolName);
  ensureStateDir();
  fs.writeFileSync(PERMISSIONS_PATH, JSON.stringify({ allow: rules }, null, 2) + "\n", { mode: 0o600 });
}
