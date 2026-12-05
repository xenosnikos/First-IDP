#!/usr/bin/env node
// twizz-nebula bridge (docs/NEBULA-SSO-PLAN.md §6, Phase 2). One small file, no dependencies,
// Node >= 18. Claude Desktop (twizz-nebula.mcpb) and Claude Code (plugin / `claude mcp add`)
// run it as a stdio MCP server; it forwards every message to Nebula's MCP endpoint over the
// VPN with the person's Nebula token.
//
// Sign-in: on first use it opens the browser on Nebula's sign-in (Google SSO, twizz.com),
// receives a one-time code on a loopback port, swaps it for a 12 h token and keeps the token in
// ~/.config/twizz-nebula/token.json (Windows: %APPDATA%\twizz-nebula), mode 0600. Every Claude
// app of the same laptop user reads the same file: one sign-in serves them all. No keys, no
// gh / gcloud / AWS CLI on the laptop: Nebula holds every credential.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, openSync, closeSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const BASE = (process.env.NEBULA_URL || "https://nebula.prv.twizz.com").replace(/\/+$/, "");
const CLIENT_ID = "nebula-local";
const DIR = platform() === "win32" ? join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "twizz-nebula") : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "twizz-nebula");
const TOKEN_FILE = join(DIR, "token.json");
const LOCK_FILE = join(DIR, "login.lock");
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const VERSION = "0.1.0";

const log = (...a) => process.stderr.write(`[nebula-bridge] ${a.join(" ")}\n`);
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const b64url = (b) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── token file ─────────────────────────────────────────────────────────────────────────
function readToken() {
  try {
    const t = JSON.parse(readFileSync(TOKEN_FILE, "utf8"));
    return typeof t.token === "string" && Date.parse(t.expiresAt) > Date.now() + 60_000 ? t.token : null;
  } catch {
    return null;
  }
}
function saveToken(token, expiresIn) {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const tmp = `${TOKEN_FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ token, expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(), base: BASE }), { mode: 0o600 });
  renameSync(tmp, TOKEN_FILE);
}
function forgetToken(bad) {
  if (readToken() === bad) rmSync(TOKEN_FILE, { force: true });
}

// ── browser sign-in (authorization code + PKCE, loopback) ──────────────────────────────
function openBrowser(url) {
  // NEBULA_NO_BROWSER=1: never open a browser (wrong default browser/profile); the link is in the
  // log and in the answer to the first Nebula call, to open in the right one
  if (process.env.NEBULA_NO_BROWSER) return log(`open this link in your work browser to sign in to Nebula: ${url}`);
  const p = platform();
  const [cmd, args] = p === "darwin" ? ["open", [url]] : p === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    const c = spawn(cmd, args, { detached: true, stdio: "ignore" });
    c.on("error", () => log(`open this link to sign in to Nebula: ${url}`));
    c.unref();
  } catch {
    log(`open this link to sign in to Nebula: ${url}`);
  }
}

// The lock holds the signing-in process id, so a lock left by a process that died (an app quit
// mid sign-in) is taken over at once instead of blocking for 5 minutes.
function lockHolderAlive() {
  try {
    const pid = Number(readFileSync(LOCK_FILE, "utf8").trim());
    if (!pid || Date.now() - statSync(LOCK_FILE).mtimeMs > LOGIN_TIMEOUT_MS) return false;
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === "EPERM";
  }
}
function takeLock() {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(LOCK_FILE, "wx", 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch {
      if (lockHolderAlive()) return false;
      rmSync(LOCK_FILE, { force: true });
    }
  }
  return false;
}
process.on("exit", () => {
  try {
    if (Number(readFileSync(LOCK_FILE, "utf8").trim()) === process.pid) rmSync(LOCK_FILE, { force: true });
  } catch {}
});

async function browserLogin() {
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(16));
  let resolveCode, rejectCode;
  const got = new Promise((res, rej) => ((resolveCode = res), (rejectCode = rej)));
  const server = createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname !== "/callback") return res.writeHead(404).end();
    const ok = u.searchParams.get("state") === state && u.searchParams.get("code");
    res.writeHead(ok ? 200 : 400, { "content-type": "text/html; charset=utf-8" });
    res.end(ok ? "<h3>Signed in to Nebula.</h3><p>You can close this tab and go back to Claude.</p>" : "<h3>Nebula sign-in failed.</h3><p>Go back to Claude and try again.</p>");
    ok ? resolveCode(u.searchParams.get("code")) : rejectCode(new Error("sign-in returned an unexpected answer"));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const redirectUri = `http://127.0.0.1:${server.address().port}/callback`;
  const q = new URLSearchParams({ response_type: "code", client_id: CLIENT_ID, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state });
  const url = `${BASE}/api/oauth/authorize?${q}`;
  lastLoginUrl = url;
  log(`opening the browser for Nebula sign-in (Google, twizz.com). If nothing opens, use: ${url}`);
  openBrowser(url);
  const timer = setTimeout(() => rejectCode(new Error("sign-in not finished within 5 minutes")), LOGIN_TIMEOUT_MS);
  try {
    const code = await got;
    const r = await fetch(`${BASE}/api/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: CLIENT_ID, redirect_uri: redirectUri }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || !body.access_token) throw new Error(body.error_description || `token exchange failed (${r.status})`);
    saveToken(body.access_token, body.expires_in || 12 * 3600);
    log("signed in to Nebula.");
    return body.access_token;
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

let loginInFlight = null;
let lastLoginUrl = null;
/** A tool call made while the sign-in is open waits up to a minute, then answers with the link
 *  (so a person whose browser did not open still sees where to sign in, inside Claude). */
function withSignInHint(p) {
  return Promise.race([
    p,
    sleep(60_000).then(() => {
      throw new Error(`finish signing in to Nebula in your browser${lastLoginUrl ? `: ${lastLoginUrl}` : ""}, then retry`);
    }),
  ]);
}
/** A valid token: from the file, from another app's sign-in in progress, or a new browser sign-in. */
function getToken({ interactive = true } = {}) {
  const t = readToken();
  if (t) return Promise.resolve(t);
  if (!interactive) return Promise.resolve(null);
  if (loginInFlight) return loginInFlight;
  loginInFlight = (async () => {
    try {
      if (takeLock()) {
        try {
          return await browserLogin();
        } finally {
          rmSync(LOCK_FILE, { force: true });
        }
      }
      // another Claude app is signing in: wait for its token
      const until = Date.now() + LOGIN_TIMEOUT_MS;
      while (Date.now() < until) {
        await sleep(1000);
        const t2 = readToken();
        if (t2) return t2;
      }
      throw new Error("sign-in not finished within 5 minutes");
    } finally {
      loginInFlight = null;
    }
  })();
  return loginInFlight;
}

// ── forwarding ─────────────────────────────────────────────────────────────────────────
const OFFLINE = `Nebula is not reachable at ${BASE}. Connect NetBird (sign in with your twizz.com Google account) and retry.`;

async function post(msg, token) {
  return fetch(`${BASE}/api/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, "user-agent": `twizz-nebula-bridge/${VERSION}` },
    body: JSON.stringify(msg),
    signal: AbortSignal.timeout(170_000),
  });
}

function emitBody(text, contentType) {
  if (!text.trim()) return;
  if (contentType.includes("text/event-stream")) {
    for (const line of text.split(/\r?\n/)) if (line.startsWith("data:")) emitBody(line.slice(5), "application/json");
    return;
  }
  const v = JSON.parse(text);
  for (const m of Array.isArray(v) ? v : [v]) send(m);
}

let toldListChanged = false;
async function forward(msg) {
  const isRequest = msg && msg.id !== undefined && msg.method;
  const fail = (message) => isRequest && send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message } });

  // Before the first sign-in, answer the handshake here so the Claude app does not time out
  // while the person signs in; the tools appear (list_changed) once signed in.
  if (!readToken() && (msg.method === "initialize" || msg.method === "notifications/initialized" || msg.method === "tools/list")) {
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion || "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "nebula", version: VERSION }, instructions: "Nebula: sign-in opens in your browser (Google, twizz.com). The Nebula tools appear once you are signed in." } });
    } else if (msg.method === "tools/list") {
      send({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } });
    }
    getToken()
      .then(() => {
        if (!toldListChanged) {
          toldListChanged = true;
          send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
        }
      })
      .catch((e) => log(`Nebula sign-in did not complete: ${e.message}`));
    return;
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    let token;
    try {
      token = await withSignInHint(getToken());
    } catch (e) {
      return fail(`Nebula sign-in not complete: ${e.message}`);
    }
    let r;
    try {
      r = await post(msg, token);
    } catch {
      return fail(OFFLINE);
    }
    if (r.status === 401 && attempt === 0) {
      forgetToken(token); // expired, revoked or disabled: sign in again once
      continue;
    }
    const text = await r.text();
    if (!r.ok && r.status !== 202) {
      let reason = `Nebula answered ${r.status}`;
      try {
        reason = JSON.parse(text).error?.message || reason;
      } catch {}
      if (r.status === 502 || r.status === 503 || r.status === 504) reason = `${reason}. ${OFFLINE}`;
      return fail(reason);
    }
    try {
      emitBody(text, r.headers.get("content-type") || "");
    } catch {
      fail("Nebula sent an answer the bridge could not read");
    }
    return;
  }
}

// ── stdio loop ─────────────────────────────────────────────────────────────────────────
const pending = new Set();
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
  }
  for (const m of Array.isArray(msg) ? msg : [msg]) {
    const p = forward(m).catch((e) => log(`unexpected: ${e.message}`));
    pending.add(p);
    p.finally(() => pending.delete(p));
  }
});
// the client closed stdin: finish what is in flight (bounded), then exit
rl.on("close", async () => {
  await Promise.race([Promise.allSettled([...pending]), sleep(30_000)]);
  process.exit(0);
});
log(`twizz-nebula bridge ${VERSION} → ${BASE}${readToken() ? " (signed in)" : " (sign-in opens on first use)"}`);
