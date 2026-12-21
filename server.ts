import { serveDir } from "https://deno.land/std@0.224.0/http/file_server.ts";
import { Chess } from "npm:chess.js@0.10.3";
import { handleFeedbackRequest } from "./feedback.ts";
import iconManifest from "./public/icon-manifest.json" with { type: "json" };
import { createAccountStore, OWNER_USERNAME, PROFILE_AVATARS, usernameKey } from "./accounts.ts";
import { createAccessStore } from "./access.ts";
import additionalGames from "./public/additional-games.json" with { type: "json" };
import { createStatisticsStore, type GameStat } from "./statistics.ts";
import {
  createSessionStore,
  deriveSessionKey,
  isToken,
  TOKEN_V2,
} from "./sessions.ts";

const GITHUB_RAW = "https://raw.githubusercontent.com/jo-jo-home/ojjys-game-hub/master/public";
const GITHUB_TOKEN = Deno.env.get("GITHUB_TOKEN") || "";

const MIME: Record<string, string> = {
  ".html": "text/html", ".js": "application/javascript", ".css": "text/css",
  ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".gif": "image/gif", ".svg": "image/svg+xml",
  ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2",
  ".ttf": "font/ttf", ".mp3": "audio/mpeg", ".ogg": "audio/ogg",
  ".wav": "audio/wav", ".mp4": "video/mp4", ".webm": "video/webm",
  ".wasm": "application/wasm", ".unityweb": "application/octet-stream",
  ".data": "application/octet-stream", ".swf": "application/x-shockwave-flash",
  ".xml": "application/xml", ".txt": "text/plain", ".mem": "application/octet-stream",
  ".webmanifest": "application/manifest+json",
  ".webp": "image/webp",
};

// Offline mode files, served before the password check on purpose: the
// browser re-fetches sw.js periodically to look for updates, and if a cold
// isolate answered that with a redirect to /login the browser would throw
// the service worker away and offline mode would quietly stop working.
// Nothing here is secret — the game list is already on the hub page.
// The two app icons are here too: the browser reads them when offering to
// install, and an installed app's icon must not depend on a live session.
const OFFLINE_FILES: Record<string, string> = {
  "/sw.js": "application/javascript",
  "/offline.js": "application/javascript",
  "/session.js": "application/javascript",
  "/cloak.js": "application/javascript",
  "/themes.js": "application/javascript",
  "/hub-ui.js": "application/javascript",
  "/admin.js": "application/javascript",
  "/me.js": "application/javascript",
  "/profiles.js": "application/javascript",
  "/profiles.css": "text/css",
  "/account-favorites.js": "application/javascript",
  "/feedback.js": "application/javascript",
  "/birthday.js": "application/javascript",
  "/birthday.css": "text/css",
  "/icon-manifest.json": "application/json",
  "/theme-presets.js": "application/javascript",
  "/chess-theme.css": "text/css",
  "/bg.js": "application/javascript",
  "/theme.css": "text/css",
  "/hub.css": "text/css",
  "/offline-manifest.json": "application/json",
  "/manifest.webmanifest": "application/manifest+json",
  "/icons/hub-192.png": "image/png",
  "/icons/hub-512.png": "image/png",
};

// Read once per isolate and kept with a content ETag. These files can't
// change under a running deployment, so there is no reason to touch the disk
// or rehash them per request.
type StaticFile = { body: Uint8Array<ArrayBuffer>; etag: string };
const staticFiles = new Map<string, StaticFile>();
async function getStaticFile(path: string): Promise<StaticFile> {
  const hit = staticFiles.get(path);
  if (hit) return hit;
  const body = await Deno.readFile(`public${path}`);
  const digest = await crypto.subtle.digest("SHA-1", body);
  const etag = `"${Array.from(new Uint8Array(digest)).slice(0, 10)
    .map((b) => b.toString(16).padStart(2, "0")).join("")}"`;
  const entry = { body, etag };
  staticFiles.set(path, entry);
  return entry;
}

// The commit sha offline downloads are pinned to. Branch refs on
// raw.githubusercontent.com have been seen to 404 for files that resolve
// fine by sha, and a sha also stops a push mid-download from mixing two
// versions of a game together. Cached for an hour per isolate.
let _rev = { sha: "", at: 0 };
async function getRev(): Promise<string> {
  if (_rev.sha && Date.now() - _rev.at < 3600_000) return _rev.sha;
  try {
    const headers: Record<string, string> = {
      "Accept": "application/vnd.github+json",
      "User-Agent": "ojjys-game-hub",
    };
    if (GITHUB_TOKEN) headers["Authorization"] = `token ${GITHUB_TOKEN}`;
    const resp = await fetch(
      "https://api.github.com/repos/jo-jo-home/ojjys-game-hub/commits/master",
      { headers },
    );
    if (resp.ok) {
      const data = await resp.json();
      if (data.sha) _rev = { sha: data.sha, at: Date.now() };
    }
  } catch { /* keep whatever we had */ }
  return _rev.sha || "master";
}

function getMime(path: string): string {
  const i = path.lastIndexOf(".");
  return i >= 0 ? (MIME[path.substring(i).toLowerCase()] || "application/octet-stream") : "application/octet-stream";
}

const JSON_CT = { "Content-Type": "application/json" };

// Sent on every HTML page. Session tokens travel in ?token= on /hub URLs,
// and no-referrer stops that URL being handed to any third party a game
// happens to load (ads, analytics, fonts) in a Referer header.
const HTML_HEADERS: Record<string, string> = {
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

const PASSWORD_HASH = "e45a75946dfd565c118d6a8c1f6d35a53add22e4f2f0582166cc9ef83b58106c";

// Sessions live in KV, not in memory. Deno Deploy starts and stops isolates
// freely and runs several at once, so an in-memory Set meant everyone was
// logged out whenever that happened, and a login on one isolate was not
// recognised by another.
// Sessions v2. A session token is a signed statement of who signed in and
// when — it verifies itself with no database read at all. The database is
// only consulted to enforce explicit revocations, bans and password
// changes, and when it cannot answer (a hiccup, or the data was lost), the
// signature already proved the sign-in, so the person stays signed in.
// That is what "log in once" means: only signing out, an explicit ban, or
// roughly a browser-generation of time (the ~400-day cookie cap) ends it.
const SESSION_TTL_MS = 397 * 86_400_000; // matches the cookie's Max-Age
const SESSION_ROTATE_MS = 30 * 86_400_000; // mint a fresh token monthly, silently

// Remember decoded session payloads briefly. Session existence and account
// status are still checked together once per HTTP request so revocations take
// effect immediately, even when a deployment isolate has a warm cache.
const SESSION_CACHE_MS = 60_000;
// `at` is when they signed in; `seen` slides the expiry and is the last time
// they loaded a page, which is what tells the panel who is actually here.
type SessionInfo = { at: number; code: string; label: string; role: string; seen?: number; device?: string; account?: string; accountVersion?: string };
const SEEN_INTERVAL_MS = 300_000;   // don't write KV more often than this
const verifiedSessions = new Map<string, { at: number; info: SessionInfo }>();
// The identity behind a request, or null when there isn't one.
//
// `kind` records which generation the presented token belongs to and
// `rotate` that it should be replaced — /api/session is the one place that
// can hand a fresh token back, so every other handler just reads `info`.
type ResolvedSession = {
  token: string;
  info: SessionInfo;
  kind: "v2" | "legacy";
  rotate: boolean;
};
const requestSessions = new WeakMap<Request, Promise<ResolvedSession | null>>();

// ---- who has access -------------------------------------------------------
//
// The hub had one shared password and sessions recorded nothing but a
// timestamp, so every visitor was indistinguishable: there was no way to see
// who was using it and no way to remove one person without changing the
// password for everybody.
//
// Access is now a set of codes, one per person, each with a label only the
// owner sees. KV holds a hash of the code, never the code itself, so a dump of
// the database does not hand out access.
//
//   ["hub_codes", sha256(code)]        { label, role, createdAt, revokedAt,
//                                        lastSeen, opens }
//   ["hub_sessions", token]            { at, code, label, role, seen }
//   ["hub_activity", ts, code, row]    { game, label }   expires on its own
//
// Activity is keyed by time first because KV sorts by the whole key: with the
// code first, "the newest rows" would mean the newest rows of whichever code
// sorts last, not the newest overall.
//
// The old shared password still works, as a built-in code labelled "shared
// password", so nothing breaks the day this ships. It can be switched off from
// the admin panel once everyone has their own.
const ACTIVITY_TTL_MS = 14 * 86_400_000;
// Playtime is the one thing meant to accumulate over a long stretch, so it
// lives longer than the recent-activity feed.
// The client beats while a game tab is open and visible. Presence rows expire
// a little after a missed beat, so "who is playing right now" cleans itself up
// the moment someone closes the tab — no logout event needed.
const HEARTBEAT_MS = 15_000;
const PRESENCE_TTL_MS = 45_000;
const SHARED_CODE = "shared";

// ADMIN_PASSWORD enables the environment-managed ojjy account. ADMIN_CODE is
// accepted for legacy owner sign-in only until the new password is configured.
const ADMIN_CODE = Deno.env.get("ADMIN_CODE") || "";
const ADMIN_PASSWORD = Deno.env.get("ADMIN_PASSWORD") || "";

// ---- sessions v2 ----------------------------------------------------------
//
// A session token is a signed statement of who signed in and when — it
// verifies itself with no database read at all. The database is only
// consulted to enforce explicit revocations, bans and password changes,
// and when it cannot answer (a hiccup, or the data was lost), the
// signature already proved the sign-in, so the person stays signed in.
// That is what "log in once" means: only signing out, an explicit ban, or
// roughly a browser-generation of time (the ~400-day cookie cap) ends it.

const SESSION_SECRET = Deno.env.get("SESSION_SECRET") || "";
let _sessions: ReturnType<typeof createSessionStore> | null = null;
async function sessions() {
  if (!_sessions) {
    // The signing key comes from the deployment's environment secrets, so
    // it survives database resets; only a deployment with no env secret at
    // all falls back to a key stored in the database.
    const material = [SESSION_SECRET, ADMIN_PASSWORD, ADMIN_CODE].filter(Boolean).join("|");
    const key = await deriveSessionKey(material, await getKv());
    _sessions = createSessionStore(getKv, key, () => Date.now(), SESSION_TTL_MS, SESSION_ROTATE_MS);
  }
  return _sessions;
}

// Everything that ends sessions on purpose goes through these hooks, so
// v2 tokens actually die when an owner bans an account, resets a password,
// blocks a device or ends a session. Best-effort by design: the action
// stands even if its tombstone write cannot be recorded.
const revocation = {
  async revokeToken(token: string): Promise<void> {
    try { await (await sessions()).revokeToken(token); } catch { /* stands anyway */ }
  },
  async revokeCode(code: string): Promise<void> {
    try { await (await sessions()).revokeCode(code); } catch { /* stands anyway */ }
  },
};

const accounts = createAccountStore(getKv, ADMIN_PASSWORD, undefined, revocation);
const statistics = createStatisticsStore(getKv);
const access = createAccessStore(getKv, !!ADMIN_PASSWORD, !!ADMIN_CODE, revocation);

type CodeRecord = {
  label: string;
  role: "user" | "admin";
  createdAt: number;
  revokedAt: number | null;
  lastSeen: number;
  opens: number;
  // 0 means "don't enforce, just tell me". Anything higher refuses a new
  // device once the code already has that many.
  deviceLimit?: number;
};

// One row per browser that has used a code. This is what answers "is someone
// passing their code around?", which a code on its own cannot: a code used by
// four people looks exactly like a code used once, four times.
//
//   ["hub_devices", code, deviceId] -> DeviceRecord
//
// The id is a random uuid the browser keeps in localStorage. Clearing site
// data makes a device look new, and two browsers on one computer look like
// two devices — so this counts browsers, not people, and the panel says so.
type DeviceRecord = {
  first: number;
  last: number;
  ua: string;        // "Chrome on ChromeOS", never the raw user-agent string
  net: string;       // a salted hash of the IP, so networks can be compared
  opens: number;
  label: string;     // whatever the owner renames it to
  blocked: boolean;
};

function normaliseCode(input: string): string {
  return input.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

async function getCode(hash: string): Promise<CodeRecord | null> {
  const entry = await (await getKv()).get<CodeRecord>(["hub_codes", hash]);
  return entry.value ?? null;
}

async function touchCode(hash: string, opened: boolean): Promise<void> {
  if (hash === SHARED_CODE || hash === "owner") return;   // not KV-backed
  const kv = await getKv();
  const entry = await kv.get<CodeRecord>(["hub_codes", hash]);
  const record = entry.value;
  if (!record || record.revokedAt) return;
  record.lastSeen = Date.now();
  if (opened) record.opens = (record.opens || 0) + 1;
  await kv.atomic().check(entry).set(entry.key, record).commit();
}

// A device id is generated by the browser and kept in localStorage. It is
// only ever compared, never trusted for authority — a forged one can at worst
// make a device look like a different device of the same code.
function deviceFrom(value: string | null): string | null {
  const v = (value || "").trim();
  return /^[A-Za-z0-9-]{8,64}$/.test(v) ? v : null;
}

// A short, readable summary instead of the full user-agent string: enough to
// tell two devices apart in a list, without keeping a fingerprint.
function uaSummary(ua: string): string {
  const s = ua || "";
  const browser = /Edg\//.test(s) ? "Edge"
    : /OPR\//.test(s) ? "Opera"
    : /Firefox\//.test(s) ? "Firefox"
    : /Chrome\//.test(s) ? "Chrome"
    : /Safari\//.test(s) ? "Safari"
    : "browser";
  const os = /CrOS/.test(s) ? "ChromeOS"
    : /Windows/.test(s) ? "Windows"
    : /iPhone|iPad/.test(s) ? "iOS"
    : /Android/.test(s) ? "Android"
    : /Mac OS X/.test(s) ? "Mac"
    : /Linux/.test(s) ? "Linux"
    : "unknown";
  return `${browser} on ${os}`;
}

// Addresses are hashed, not stored. The panel only ever needs to ask "is this
// the same network as that one?", which a hash answers, and a leak of the
// database then does not hand over where a group of schoolkids live.
async function netHash(req: Request): Promise<string> {
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  if (!ip) return "";
  return (await sha256(ip + "|" + (ADMIN_PASSWORD || ADMIN_CODE || PASSWORD_HASH))).slice(0, 12);
}

async function getDevice(code: string, id: string): Promise<DeviceRecord | null> {
  const e = await (await getKv()).get<DeviceRecord>(["hub_devices", code, id]);
  return e.value ?? null;
}

// Upserts the device row. Never throws: this is bookkeeping, and a request
// must not fail because it could not be written.
async function recordDevice(
  code: string, id: string, req: Request, opened: boolean,
): Promise<void> {
  try {
    const now = Date.now();
    const existing = await getDevice(code, id);
    const rec: DeviceRecord = existing ?? {
      first: now, last: now, ua: uaSummary(req.headers.get("user-agent") || ""),
      net: await netHash(req), opens: 0, label: "", blocked: false,
    };
    rec.last = now;
    if (opened) rec.opens = (rec.opens || 0) + 1;
    // Refreshed each time: people move between home and school wifi, and the
    // current network is the useful one.
    rec.net = await netHash(req);
    await (await getKv()).set(["hub_devices", code, id], rec, { expireIn: ACTIVITY_TTL_MS * 4 });
  } catch { /* bookkeeping only */ }
}

async function listDevices(code: string): Promise<(DeviceRecord & { id: string })[]> {
  const out: (DeviceRecord & { id: string })[] = [];
  try {
    for await (const e of (await getKv()).list<DeviceRecord>({ prefix: ["hub_devices", code] })) {
      if (e.value) out.push({ id: String(e.key[2]), ...e.value });
    }
  } catch { /* an unreadable list is an empty list, not an error page */ }
  return out;
}

// Turns a code's device list into something the owner can act on.
//
// Nothing here is proof. A person with a laptop and a phone looks like two
// devices, and clearing site data makes one device look like two. What it can
// say is how unusual the pattern is, and the panel words it that way.
function shareVerdict(devices: DeviceRecord[]): {
  active: number; networks: number; concurrent: boolean; suspicion: string;
} {
  const fortnight = Date.now() - ACTIVITY_TTL_MS;
  const live = devices.filter((d) => d.last >= fortnight && !d.blocked);
  const networks = new Set(live.map((d) => d.net).filter(Boolean)).size;

  // Two devices used within ten minutes of each other, from two different
  // networks, is the one pattern a single person can't easily produce.
  let concurrent = false;
  for (let i = 0; i < live.length && !concurrent; i++) {
    for (let j = i + 1; j < live.length; j++) {
      if (Math.abs(live[i].last - live[j].last) < 600_000 &&
          live[i].net && live[j].net && live[i].net !== live[j].net) {
        concurrent = true;
        break;
      }
    }
  }

  let suspicion = "none";
  if (concurrent) suspicion = "high";
  else if (live.length >= 4 || networks >= 3) suspicion = "likely";
  else if (live.length === 3) suspicion = "maybe";
  return { active: live.length, networks, concurrent, suspicion };
}

// ---- playtime -------------------------------------------------------------
//
// One record per person per game, holding both how many times they opened it
// and how long they have had it open:
//
//   ["hub_playtime", code, game] -> { ms, opens, first, last }
//
// Opens come from /api/played (the click), ms from /api/playing (a heartbeat
// the open game tab sends every ${HEARTBEAT_MS / 1000}s while it is visible).
// This is what makes "your total playtime" and "most played" possible, for the
// person themselves and in aggregate for the owner.
async function recordOpen(code: string, game: string): Promise<void> {
  try { await statistics.recordOpen(code, game); } catch { /* best-effort */ }
}

async function recordPlaying(code: string, game: string): Promise<void> {
  try { await statistics.recordPlaying(code, game); } catch { /* best-effort */ }
}

// The name a game shows on the hub, for stats pages. Falls back to the id.
const GAME_NAMES: Record<string, string> = {};

// Records that this person is in this game right now. The row expires on its
// own, so presence needs no cleanup and no "stopped playing" signal.
async function markPresence(
  code: string, game: string, label: string, device: string | null,
): Promise<void> {
  try {
    await (await getKv()).set(["hub_now", code], {
      game, label, device, at: Date.now(),
    }, { expireIn: PRESENCE_TTL_MS });
  } catch { /* best-effort */ }
}

async function livePresence(): Promise<
  { code: string; game: string; label: string; at: number }[]
> {
  const out: { code: string; game: string; label: string; at: number }[] = [];
  try {
    for await (
      const e of (await getKv()).list<{ game: string; label: string; at: number }>(
        { prefix: ["hub_now"] })
    ) {
      if (e.value) out.push({ code: String(e.key[1]), ...e.value });
    }
  } catch { /* empty */ }
  return out.sort((a, b) => b.at - a.at);
}

// Resolves what was typed into the login box. Returns null when it is not
// anything we accept.
async function identify(input: string): Promise<SessionInfo | null> {
  const typed = input.trim();
  if (!typed) return null;
  // The shared password and the owner code are pure computation; a database
  // that cannot answer must not turn them into an error page at the exact
  // moment somebody is signing in. If the policy row is unreadable, assume
  // the documented defaults (legacy access on) rather than failing the
  // sign-in. Minted codes still need the database and stay behind their own
  // try/catch below.
  let policy;
  try {
    policy = await access.policy();
  } catch {
    policy = {
      legacyEnabled: true,
      sharedEnabled: true,
      adminCodeEnabled: !!ADMIN_CODE && !ADMIN_PASSWORD,
    };
  }
  if (!policy.legacyEnabled) return null;

  // the bootstrap owner code, straight from the environment
  if (policy.adminCodeEnabled && normaliseCode(typed) === normaliseCode(ADMIN_CODE)) {
    return { at: Date.now(), code: "owner", label: "owner", role: "admin" };
  }

  // The original shared password, unless it has been retired. Checked before
  // the code lookup because it is pure computation: until this was reordered,
  // signing in with the password everyone already uses depended on two
  // database reads that the old code never needed, so a KV blip looked
  // exactly like "the password stopped working".
  if (policy.sharedEnabled && (await sha256(typed)) === PASSWORD_HASH) {
    return { at: Date.now(), code: SHARED_CODE, label: "shared password", role: "user" };
  }

  // a minted access code
  try {
    const hash = await sha256(normaliseCode(typed));
    const record = await getCode(hash);
    if (record && !record.revokedAt) {
      return { at: Date.now(), code: hash, label: record.label, role: record.role };
    }
  } catch { /* unreachable database: fall through rather than reject the login */ }

  return null;
}

let _kv: Deno.Kv | null = null;
async function getKv(): Promise<Deno.Kv> {
  if (!_kv) _kv = await Deno.openKv();
  return _kv;
}

async function sha256(str: string): Promise<string> {
  const data = new TextEncoder().encode(str);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, "0")).join("");
}

function generateToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function getSessionFromCookie(req: Request): string | null {
  const cookie = req.headers.get("cookie") || "";
  // Anchored to a whole cookie name. Without the boundary, any other cookie
  // whose name merely ends in "session" (a game on this origin can set one)
  // would match the substring and shadow the real token — which reads as
  // being logged out for no reason. The value is any token shape; the
  // resolver decides whether it is a real one.
  const match = cookie.match(/(?:^|;\s*)session=([^;\s]+)/);
  return match ? match[1] : null;
}

function sessionCookie(token: string): string {
  return `session=${token}; Path=/; HttpOnly; SameSite=None; Secure; ` +
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
}

// The bookkeeping row behind a session: it powers the admin panel's session
// list and "who is online", nothing more. A v2 token stays valid without
// it, which is the whole point — losing these rows must never log anyone
// out.
async function addSession(token: string, info: SessionInfo): Promise<void> {
  await (await getKv()).set(["hub_sessions", token], info, {
    expireIn: SESSION_TTL_MS,
  });
  verifiedSessions.set(token, { at: Date.now(), info });
}

async function readSession(token: string): Promise<SessionInfo | null> {
  const seen = verifiedSessions.get(token);
  let info = seen && Date.now() - seen.at < SESSION_CACHE_MS ? seen.info : null;
  // Sessions created before access codes existed hold only { at }, so fill in
  // the gaps rather than logging those people out.
  if (!info) {
    const entry = await (await getKv()).get<SessionInfo>(["hub_sessions", token]);
    if (!entry.value) { verifiedSessions.delete(token); return null; }
    info = {
      at: entry.value.at || Date.now(), code: entry.value.code || SHARED_CODE,
      label: entry.value.label || "shared password", role: entry.value.role || "user",
      seen: entry.value.seen || entry.value.at || undefined, device: entry.value.device,
      account: entry.value.account, accountVersion: entry.value.accountVersion,
    };
    verifiedSessions.set(token, { at: Date.now(), info });
  }
  // Never let an isolate's warm cache bypass logout or account revocation.
  // Account + session checks use one batched KV read, once per HTTP request.
  if (!(info.account ? await accounts.sessionValid(info, token) : await access.sessionValid(info, token))) {
    verifiedSessions.delete(token);
    return null;
  }
  return info;
}

// Records that this session is still being used, and pushes its expiry out.
// Rate-limited, and it never throws: nothing about a request should fail
// because the bookkeeping did.
async function touchSession(req: Request): Promise<void> {
  let token: string | null = null;
  let info: SessionInfo | null = null;
  try {
    token = await getSessionToken(req);
    info = token ? await getSession(req) : null;
  } catch { return; }
  if (!token || !info) return;
  const now = Date.now();
  if (now - (info.seen || info.at) < SEEN_INTERVAL_MS) return;
  info.seen = now;
  const device = deviceFrom(req.headers.get("x-device")) || info.device || null;
  if (device) {
    info.device = device;
    await recordDevice(info.code, device, req, false);
  }
  try {
    // A full window from now, not what was left of the old one: the session
    // should end after a month of not being used, not a month after signing in.
    const kv = await getKv();
    const entry = await kv.get<SessionInfo>(["hub_sessions", token]);
    if (!entry.value || entry.value.code !== info.code || entry.value.accountVersion !== info.accountVersion) return;
    const updated = await kv.atomic().check(entry).set(entry.key, info, { expireIn: SESSION_TTL_MS }).commit();
    if (!updated.ok) return;
    verifiedSessions.set(token, { at: now, info });
  } catch { /* the heartbeat is never worth failing a request over */ }
}

// The identity behind a request, or null when there isn't one.
async function getSession(req: Request): Promise<SessionInfo | null> {
  return (await resolveSession(req))?.info || null;
}

async function isAdmin(req: Request): Promise<boolean> {
  const info = await getSession(req);
  return info?.role === "admin";
}

async function getSessionToken(req: Request): Promise<string | null> {
  return (await resolveSession(req))?.token || null;
}

async function resolveToken(token: string): Promise<ResolvedSession | null> {
  if (TOKEN_V2.test(token)) {
    // v2: the token proves itself. The database is only asked for explicit
    // revocations, and an unreadable or wiped database fails open — the
    // signature already proved the sign-in.
    const verified = await (await sessions()).verify(token);
    if (!verified) return null;
    // The bootstrap ADMIN_CODE owner retires once ADMIN_PASSWORD exists —
    // the same rule the old KV path enforced, decided from the env alone.
    if (!verified.info.account && verified.info.code === "owner" && ADMIN_PASSWORD) return null;
    return {
      token,
      info: {
        at: verified.issuedAt,
        code: verified.info.code,
        label: verified.info.label,
        role: verified.info.role,
        account: verified.info.account,
        accountVersion: verified.info.accountVersion,
      },
      kind: "v2",
      rotate: verified.rotate,
    };
  }
  // Legacy 64-hex token: its only proof of authenticity is the database
  // row, so this path stays strict — and the /api/session response
  // upgrades it to a v2 token so this browser never needs the row again.
  const info = await readSession(token);
  if (!info) return null;
  return { token, info, kind: "legacy", rotate: true };
}

function resolveSession(req: Request): Promise<ResolvedSession | null> {
  const cached = requestSessions.get(req);
  if (cached) return cached;
  const result = (async () => {
    const param = new URL(req.url).searchParams.get("token");
    const cookie = getSessionFromCookie(req);
    for (const token of [param, cookie]) {
      if (!token || !isToken(token)) continue;
      const resolved = await resolveToken(token);
      if (resolved) return resolved;
    }
    return null;
  })();
  requestSessions.set(req, result);
  return result;
}

async function isAuthenticated(req: Request): Promise<boolean> {
  return (await getSessionToken(req)) !== null;
}

// ========== Online chess multiplayer state ==========
interface ActiveGame {
  chess: any;
  white: string; black: string;
  wSocket: WebSocket | null; bSocket: WebSocket | null;
  wTime: number; bTime: number; increment: number;
  lastMoveAt: number; clockRunning: boolean;
  clockInterval: ReturnType<typeof setInterval> | null;
  timeControl: string; startedAt: number;
  moves: string[];
  drawOfferedBy: string | null;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
}

const matchmakingQueue = new Map<string, { ws: WebSocket; username: string; timeControl: string; queuedAt: number }>();
const activeGames = new Map<string, ActiveGame>();
const playerGameMap = new Map<string, string>();
const playerSockets = new Map<string, WebSocket>();

function parseTimeControl(tc: string): { time: number; increment: number } {
  const [min, inc] = tc.split("|").map(Number);
  return { time: (min || 5) * 60 * 1000, increment: (inc || 0) * 1000 };
}

function sendWs(ws: WebSocket | null, data: Record<string, unknown>) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

async function endGame(gameId: string, result: string, winner: string | null) {
  const game = activeGames.get(gameId);
  if (!game) return;
  if (game.clockInterval) clearInterval(game.clockInterval);
  if (game.disconnectTimer) clearTimeout(game.disconnectTimer);

  const msg = { type: "game_over", result, winner };
  sendWs(game.wSocket, msg);
  sendWs(game.bSocket, msg);

  // Store game in KV for both players
  const kv = await getKv();
  const gameRecord = {
    gameId, white: game.white, black: game.black,
    result, winner, timeControl: game.timeControl,
    moves: game.moves, startedAt: game.startedAt, endedAt: Date.now(),
  };

  await kv.set(["chess_games", game.white.toLowerCase(), gameId], gameRecord);
  await kv.set(["chess_games", game.black.toLowerCase(), gameId], gameRecord);

  // Update stats
  for (const player of [game.white, game.black]) {
    const key = ["chess_users", player.toLowerCase()];
    const userData = await kv.get(key);
    if (!userData.value) continue;
    const u = userData.value as any;
    const stats = u.stats || { wins: 0, losses: 0, draws: 0 };
    if (!winner) {
      stats.draws++;
    } else if ((winner === "w" && player === game.white) || (winner === "b" && player === game.black)) {
      stats.wins++;
    } else {
      stats.losses++;
    }
    await kv.set(key, { ...u, stats });
  }

  // Clean up
  playerGameMap.delete(game.white.toLowerCase());
  playerGameMap.delete(game.black.toLowerCase());
  activeGames.delete(gameId);
}

async function getChessUserByToken(token: string): Promise<{ username: string; isGuest: boolean } | null> {
  const kv = await getKv();
  const session = await kv.get(["chess_sessions", token]);
  if (session.value) return { username: (session.value as any).username, isGuest: false };
  const guest = await kv.get(["chess_guest_sessions", token]);
  if (guest.value) return { username: (guest.value as any).guestName, isGuest: true };
  return null;
}

function handleWebSocket(ws: WebSocket, username: string) {
  const ukey = username.toLowerCase();
  playerSockets.set(ukey, ws);

  // Check if player has an active game (reconnect)
  const existingGameId = playerGameMap.get(ukey);
  if (existingGameId) {
    const game = activeGames.get(existingGameId);
    if (game) {
      const isWhite = game.white.toLowerCase() === ukey;
      if (isWhite) game.wSocket = ws; else game.bSocket = ws;
      if (game.disconnectTimer) { clearTimeout(game.disconnectTimer); game.disconnectTimer = null; }
      // Notify opponent
      const opponentSocket = isWhite ? game.bSocket : game.wSocket;
      sendWs(opponentSocket, { type: "opponent_reconnected" });
      // Compute current clock times (deduct elapsed for active player)
      let wTimeNow = game.wTime, bTimeNow = game.bTime;
      if (game.clockRunning) {
        const elapsed = Date.now() - game.lastMoveAt;
        const turn = game.chess.turn();
        if (turn === "w") wTimeNow = Math.max(0, wTimeNow - elapsed);
        else bTimeNow = Math.max(0, bTimeNow - elapsed);
      }
      // Send current game state
      sendWs(ws, {
        type: "game_start", gameId: existingGameId,
        color: isWhite ? "w" : "b",
        opponent: { username: isWhite ? game.black : game.white },
        wTime: wTimeNow, bTime: bTimeNow, increment: game.increment,
        fen: game.chess.fen(), moves: game.moves,
      });
    }
  }

  ws.onmessage = async (event) => {
    let msg: any;
    try { msg = JSON.parse(event.data as string); } catch { return; }

    if (msg.type === "find_game") {
      // Don't allow if already in a game
      if (playerGameMap.has(ukey)) {
        sendWs(ws, { type: "error", message: "Already in a game" });
        return;
      }
      const tc = msg.timeControl || "5|0";
      // Check queue for a match
      let matched = false;
      for (const [qKey, q] of matchmakingQueue) {
        if (q.timeControl === tc && qKey !== ukey) {
          // Match found
          matchmakingQueue.delete(qKey);
          const gameId = crypto.randomUUID();
          const { time, increment } = parseTimeControl(tc);
          const whiteIsNew = Math.random() < 0.5;
          const white = whiteIsNew ? username : q.username;
          const black = whiteIsNew ? q.username : username;
          const game: ActiveGame = {
            chess: new Chess(),
            white, black,
            wSocket: white === username ? ws : q.ws,
            bSocket: black === username ? ws : q.ws,
            wTime: time, bTime: time, increment,
            lastMoveAt: Date.now(), clockRunning: false,
            clockInterval: null, timeControl: tc,
            startedAt: Date.now(), moves: [],
            drawOfferedBy: null, disconnectTimer: null,
          };
          activeGames.set(gameId, game);
          playerGameMap.set(white.toLowerCase(), gameId);
          playerGameMap.set(black.toLowerCase(), gameId);

          const base = { gameId, wTime: time, bTime: time, increment };
          sendWs(game.wSocket, { type: "game_start", ...base, color: "w", opponent: { username: black } });
          sendWs(game.bSocket, { type: "game_start", ...base, color: "b", opponent: { username: white } });

          // Start clock check interval
          game.clockInterval = setInterval(() => {
            if (!game.clockRunning) return;
            const now = Date.now();
            const elapsed = now - game.lastMoveAt;
            const turn = game.chess.turn();
            if (turn === "w") {
              if (game.wTime - elapsed <= 0) {
                game.wTime = 0;
                endGame(gameId, "timeout", "b");
              }
            } else {
              if (game.bTime - elapsed <= 0) {
                game.bTime = 0;
                endGame(gameId, "timeout", "w");
              }
            }
          }, 500);

          matched = true;
          break;
        }
      }
      if (!matched) {
        matchmakingQueue.set(ukey, { ws, username, timeControl: tc, queuedAt: Date.now() });
        sendWs(ws, { type: "searching", timeControl: tc });
      }

    } else if (msg.type === "cancel_search") {
      matchmakingQueue.delete(ukey);
      sendWs(ws, { type: "search_cancelled" });

    } else if (msg.type === "move") {
      const gameId = playerGameMap.get(ukey);
      if (!gameId) { sendWs(ws, { type: "error", message: "No active game" }); return; }
      const game = activeGames.get(gameId);
      if (!game) return;

      const isWhite = game.white.toLowerCase() === ukey;
      const expectedTurn = game.chess.turn();
      if ((isWhite && expectedTurn !== "w") || (!isWhite && expectedTurn !== "b")) {
        sendWs(ws, { type: "error", message: "Not your turn" });
        return;
      }

      const moveObj: any = { from: msg.from, to: msg.to };
      if (msg.promotion) moveObj.promotion = msg.promotion;
      const result = game.chess.move(moveObj);
      if (!result) {
        sendWs(ws, { type: "error", message: "Invalid move" });
        return;
      }

      // Update clocks
      const now = Date.now();
      if (game.clockRunning) {
        const elapsed = now - game.lastMoveAt;
        if (expectedTurn === "w") {
          game.wTime = Math.max(0, game.wTime - elapsed) + game.increment;
        } else {
          game.bTime = Math.max(0, game.bTime - elapsed) + game.increment;
        }
      }
      game.lastMoveAt = now;
      game.clockRunning = true;
      game.drawOfferedBy = null;
      game.moves.push(result.san);

      const moveMsg = {
        type: "move_made", from: msg.from, to: msg.to,
        promotion: msg.promotion || null, san: result.san,
        fen: game.chess.fen(),
        wTime: game.wTime, bTime: game.bTime,
        turn: game.chess.turn(),
        captured: result.captured || null,
        flags: result.flags,
      };
      sendWs(game.wSocket, moveMsg);
      sendWs(game.bSocket, moveMsg);

      // Check game over
      if (game.chess.game_over()) {
        if (game.chess.in_checkmate()) {
          await endGame(gameId, "checkmate", expectedTurn);
        } else if (game.chess.in_stalemate()) {
          await endGame(gameId, "stalemate", null);
        } else if (game.chess.in_draw()) {
          await endGame(gameId, "draw", null);
        } else if (game.chess.in_threefold_repetition()) {
          await endGame(gameId, "repetition", null);
        }
      }

    } else if (msg.type === "resign") {
      const gameId = playerGameMap.get(ukey);
      if (!gameId) return;
      const game = activeGames.get(gameId);
      if (!game) return;
      const isWhite = game.white.toLowerCase() === ukey;
      await endGame(gameId, "resign", isWhite ? "b" : "w");

    } else if (msg.type === "offer_draw") {
      const gameId = playerGameMap.get(ukey);
      if (!gameId) return;
      const game = activeGames.get(gameId);
      if (!game) return;
      game.drawOfferedBy = ukey;
      const isWhite = game.white.toLowerCase() === ukey;
      sendWs(isWhite ? game.bSocket : game.wSocket, { type: "draw_offered" });

    } else if (msg.type === "accept_draw") {
      const gameId = playerGameMap.get(ukey);
      if (!gameId) return;
      const game = activeGames.get(gameId);
      if (!game || !game.drawOfferedBy || game.drawOfferedBy === ukey) return;
      await endGame(gameId, "draw", null);
    }
  };

  ws.onclose = () => {
    playerSockets.delete(ukey);
    matchmakingQueue.delete(ukey);

    const gameId = playerGameMap.get(ukey);
    if (gameId) {
      const game = activeGames.get(gameId);
      if (game) {
        const isWhite = game.white.toLowerCase() === ukey;
        if (isWhite) game.wSocket = null; else game.bSocket = null;
        const opponentSocket = isWhite ? game.bSocket : game.wSocket;
        sendWs(opponentSocket, { type: "opponent_disconnected" });

        // Auto-resign after 60s
        game.disconnectTimer = setTimeout(() => {
          endGame(gameId, "abandon", isWhite ? "b" : "w");
        }, 60000);
      }
    }
  };
}

// Anti-inspect script injected into all HTML pages
const ANTI_INSPECT = `<script>(function(){document.addEventListener('contextmenu',function(e){e.preventDefault()});document.addEventListener('keydown',function(e){if(e.key==='F12'||(e.ctrlKey&&e.shiftKey&&(e.key==='I'||e.key==='J'||e.key==='C'))||(e.ctrlKey&&e.key==='u')||(e.metaKey&&e.altKey&&(e.key==='i'||e.key==='j'||e.key==='c'))||(e.metaKey&&e.altKey&&e.key==='u'))e.preventDefault()})})();</script>`;

// Applied before first paint so the real title never flashes. Deliberately
// inline and tiny rather than part of cloak.js, which would load too late.
// The stored value already holds the resolved title and favicon, so this
// needs no knowledge of the presets. Games set their own titles at various
// points, hence the head observer and the short burst of retries.
const CLOAK_SCRIPT = `<script>(function(){try{
var c=JSON.parse(localStorage.getItem('hub_cloak')||'null');if(!c||!c.title)return;
var ic=c.icon||'data:,',link=null;
function ap(){if(document.title!==c.title)document.title=c.title;
if(!link||!link.parentNode){link=document.querySelector("link[rel~='icon']");
if(!link){link=document.createElement('link');link.rel='icon';(document.head||document.documentElement).appendChild(link)}}
if(link.getAttribute('href')!==ic)link.setAttribute('href',ic)}
ap();document.addEventListener('DOMContentLoaded',ap);
var n=0,iv=setInterval(function(){ap();if(++n>40)clearInterval(iv)},250);
if(window.MutationObserver&&document.head)new MutationObserver(ap).observe(document.head,{childList:true,subtree:true,characterData:true});
}catch(e){}})();</script><script src="/session.js" defer></script>`;


// ===== Theme engine (client-side customization, shared by login/landing/hub) =====

// Pre-paint: applies saved theme before first render to avoid flash
// Runs before the first paint on every page, and on the ojjyChess page via the
// game-HTML injection. It owns two jobs nothing else can do this early:
// migrating the stored shape to v2, and resolving the active theme to
// attributes plus inline properties. Everything after it can assume v2.
const THEME_SCRIPT = `<script>(function(){try{
var K='hub_theme',de=document.documentElement,t=null;
try{t=JSON.parse(localStorage.getItem(K)||'null')}catch(e){}
if(!t||typeof t!=='object')t={};
if(t.v!==2){var o=t,th={},ac='p:default';
if(o.preset==='custom'&&o.colors){var q=o.colors;th.c1={id:'c1',name:'custom',base:'default',colors:{bg:q.bg||null,card:q.card||null,border:q.border||null,accent:q.accent||null,text:q.text||null,bg3:null,text2:null,dim:null,faint:null,overlay:null}};ac='c:c1'}
else if(o.preset&&o.preset!=='custom')ac='p:'+o.preset;
t={v:2,active:ac,bg:o.bg||'none',chess:o.chess||'own',adv:false,order:Object.keys(th),themes:th};
try{localStorage.setItem(K,JSON.stringify(t))}catch(e){}}
var M={bg:'--bg',card:'--bg2',border:'--border',accent:'--accent',text:'--text',bg3:'--bg3',text2:'--text2',dim:'--dim',faint:'--faint',overlay:'--overlay'};
var a=t.active||'p:default',cu=a.slice(0,2)==='c:'?(t.themes||{})[a.slice(2)]||null:null;
de.setAttribute('data-theme',(cu?cu.base:a.slice(2))||'default');
if(cu){de.setAttribute('data-custom','1');var c=cu.colors||{};for(var k in M)if(c[k])de.style.setProperty(M[k],k==='overlay'?'color-mix(in srgb,'+c[k]+' 55%,transparent)':c[k])}else de.removeAttribute('data-custom');
de.setAttribute('data-chess-theme',t.chess==='hub'?'hub':'own');
var D={density:'comfortable',font:'system',motion:'auto'};for(var g in D){if(t[g]&&t[g]!==D[g])de.setAttribute('data-'+g,t[g]);else de.removeAttribute('data-'+g)}
var mt=document.querySelector('meta[name="theme-color"]');
if(mt){var bg=getComputedStyle(de).getPropertyValue('--bg').trim();if(bg)mt.setAttribute('content',bg)}
}catch(e){}})();</script>
<link rel="stylesheet" href="/birthday.css">
<script src="/birthday.js"></script>`;

// Extra <head> content for games we own and therefore can theme. Keyed on the
// first path segment, deliberately a whitelist: theme.css is variables-only
// (no element rules), but injecting stylesheets into a third-party game is
// still not something to do blindly.
//
// ojjyChess's own CSS now reads var(--ct-*, #original). Those variables are
// only defined by chess-theme.css under html[data-chess-theme="hub"], which
// THEME_SCRIPT sets when the user turns the toggle on. Off — the default —
// every fallback is the colour that was always there.
const THEMED_GAMES: Record<string, string> = {
  ojjyChess: '<link rel="stylesheet" href="/theme.css">' +
    '<link rel="stylesheet" href="/chess-theme.css">' + THEME_SCRIPT,
};

function extraHead(pathname: string): string {
  const seg = pathname.split("/").filter(Boolean)[0] || "";
  return THEMED_GAMES[seg] || "";
}

function injectGameHead(html: string, pathname: string): string {
  // Embedded builds can contain literal </head> strings inside JavaScript.
  // Insert at the real opening head tag rather than splicing into that code.
  return html.replace(/<head\b[^>]*>/i, head => head + ANTI_INSPECT + CLOAK_SCRIPT + extraHead(pathname));
}

// Animated background engine: canvas modes + gradient + custom image (IndexedDB)

const NOT_FOUND_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>not found</title>
<link rel="stylesheet" href="/theme.css">
${THEME_SCRIPT}
<style>html{background:var(--bg)}body{background:transparent}@keyframes fin{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}*{margin:0;padding:0;box-sizing:border-box}body{min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:'Segoe UI',system-ui,-apple-system,sans-serif;color:var(--text2);text-align:center}div{max-width:320px;padding:2rem;animation:fin .55s cubic-bezier(.16,1,.3,1) both}h1{font-size:1.4rem;font-weight:300;color:var(--text);letter-spacing:.03em;margin-bottom:.7rem}p{font-size:.9rem;color:var(--dim);line-height:1.55;margin-bottom:1.4rem}a{display:inline-block;padding:.6rem 1.4rem;border:1px solid var(--border);border-radius:10px;background:var(--bg3);color:var(--text);font-size:.9rem;text-decoration:none;transition:border-color .2s cubic-bezier(.4,0,.2,1),background .2s cubic-bezier(.4,0,.2,1),transform .12s cubic-bezier(.16,1,.3,1)}a:hover{border-color:var(--accent);background:var(--border);transform:translateY(-2px)}a:active{transform:scale(.97)}a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-delay:0s!important;transition-duration:.01ms!important;transition-delay:0s!important}}</style>
</head>
<body><div>
<h1>nothing here</h1>
<p>that page doesn't exist. it may have been a game that moved.</p>
<a href="/hub">back to the hub</a>
</div>
${ANTI_INSPECT}
</body>
</html>`;

const LOGIN_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>ojjy's game hub</title>
<link rel="stylesheet" href="/theme.css">
${THEME_SCRIPT}
${CLOAK_SCRIPT}
<style>
html{background:var(--bg)}body{background:transparent}
@keyframes fin{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Segoe UI',system-ui,-apple-system,sans-serif;color:var(--text2);min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1rem}
/* the card arrives first, then its contents follow it in — one
   choreographed entrance, spring only where it's friendly */
@keyframes card-in{from{opacity:0;transform:translateY(26px) scale(.96)}}
@keyframes row-in{from{opacity:0;transform:translateY(10px)}}
@keyframes shake{10%,90%{transform:translateX(-1px)}20%,80%{transform:translateX(2px)}30%,50%,70%{transform:translateX(-4px)}40%,60%{transform:translateX(4px)}}
@keyframes spin{to{transform:rotate(360deg)}}
.l{background:color-mix(in srgb,var(--bg2) 85%,transparent);backdrop-filter:blur(14px);border:1px solid var(--border);border-radius:16px;padding:2rem;width:100%;max-width:380px;text-align:center;animation:card-in .55s cubic-bezier(.16,1,.3,1) both;box-shadow:0 18px 50px color-mix(in srgb,var(--accent) 12%,transparent)}
.l>*{animation:row-in .45s cubic-bezier(.16,1,.3,1) both;animation-delay:calc(var(--i,0)*80ms + .18s)}
.l form>*{animation:row-in .45s cubic-bezier(.16,1,.3,1) both;animation-delay:calc(var(--i,0)*70ms + .42s)}
.l details>*{animation:row-in .45s cubic-bezier(.16,1,.3,1) both;animation-delay:calc(var(--i,0)*70ms + .42s)}
h1{font-size:1.8rem;font-weight:300;color:var(--text);letter-spacing:.05em;margin-bottom:1.5rem}
.l label{display:block;text-align:left;font-size:.8rem;color:var(--text2);margin-bottom:.4rem}
.l input:not([type=hidden]){display:block;width:100%;padding:.7rem 1rem;border:1px solid var(--border);border-radius:10px;background:var(--bg);color:var(--text);font-size:1rem;outline:none;margin-bottom:1rem;transition:border-color .2s cubic-bezier(.4,0,.2,1),box-shadow .2s cubic-bezier(.4,0,.2,1)}
.l input:focus{border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 25%,transparent)}
.l input::placeholder{color:var(--faint)}
/* Chrome's autofill paints its own yellow over the theme; keep the theme */
.l input:-webkit-autofill{-webkit-box-shadow:0 0 0 1000px var(--bg) inset;-webkit-text-fill-color:var(--text);caret-color:var(--text)}
.l button{width:100%;padding:.7rem;border:1px solid var(--border);border-radius:10px;background:var(--bg3);color:var(--text);font-size:1rem;cursor:pointer;position:relative;transition:background .2s cubic-bezier(.4,0,.2,1),border-color .2s cubic-bezier(.4,0,.2,1),transform .12s cubic-bezier(.16,1,.3,1),filter .2s}
.l button:hover{background:var(--border);border-color:var(--accent)}
.l button:active{transform:scale(.97)}
.l button:focus-visible,.l summary:focus-visible,.pw-btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.l button.sending{color:transparent;pointer-events:none;filter:brightness(1.05)}
.l button.sending::after{content:"";position:absolute;inset:0;margin:auto;width:1.05em;height:1.05em;border-radius:50%;border:2.5px solid color-mix(in srgb,var(--text) 25%,transparent);border-top-color:var(--text);animation:spin .7s linear infinite}
.pw{position:relative}
.pw input{padding-right:2.9rem}
.pw-btn{position:absolute;right:.4rem;top:50%;transform:translateY(-50%);width:2.1rem;height:2.1rem;border:none;border-radius:8px;background:none;color:var(--dim);cursor:pointer;display:grid;place-items:center;padding:0;transition:color .15s,background .15s}
.pw-btn:hover{color:var(--text);background:var(--bg3)}
.caps{display:none;font-size:.72rem;color:var(--warn);text-align:left;margin:-.7rem 0 .9rem}
.caps.show{display:block;animation:fin .25s ease both}
.e{color:var(--danger);font-size:.85rem;margin-bottom:1rem;display:none;line-height:1.5}
.e.show{display:block;animation:shake .45s cubic-bezier(.36,.07,.19,.97)}
.l details{margin-top:1.2rem;font-size:.78rem;color:var(--dim)}
.l summary{cursor:pointer;transition:color .2s}
.l summary:hover{color:var(--text2)}
.l details form{margin-top:1rem}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-delay:0s!important;transition-duration:.01ms!important;transition-delay:0s!important}}
</style>
</head>
<body>
<div class="l">
<h1 style="--i:0">ojjy's game hub</h1>
<p class="e" id="e" style="--i:1" role="alert">wrong username or password</p>
<form id="account-login" method="POST" action="/login" style="--i:2">
<input type="hidden" name="mode" value="account">
<label for="login-username" style="--i:0">username</label>
<input id="login-username" type="text" name="username" placeholder="enter username..." required maxlength="32" autofocus autocomplete="username" autocapitalize="none" spellcheck="false" style="--i:1">
<label for="login-password" style="--i:2">password</label>
<span class="pw" style="--i:3">
<input id="login-password" type="password" name="password" placeholder="enter password..." required maxlength="128" autocomplete="current-password">
<button type="button" class="pw-btn" id="pw-toggle" aria-label="show password" aria-pressed="false"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg></button>
</span>
<p class="caps" id="caps" aria-live="polite">caps lock is on</p>
<input type="hidden" name="device" class="login-device">
<button type="submit" id="account-submit" style="--i:4">sign in</button>
</form>
<details id="legacy-login" style="--i:3"><summary>use an existing access code</summary>
<form method="POST" action="/login">
<label for="login-code" style="--i:0">access code</label>
<input id="login-code" type="password" name="password" placeholder="enter access code..." required autocomplete="off" style="--i:1">
<input type="hidden" name="device" class="login-device">
<button type="submit" style="--i:2">enter with code</button>
</form></details>
</div>
${ANTI_INSPECT}
<script src="/bg.js"></script>
<script>
// One random id per browser, kept for as long as its site data is. It says
// nothing about who you are; it only lets the owner see that one code is
// being used from four different browsers.
(function(){
  var k="hub_device",id="";
  try{id=localStorage.getItem(k)||""}catch(e){}
  if(!/^[A-Za-z0-9-]{8,64}$/.test(id)){
    id=(self.crypto&&crypto.randomUUID)?crypto.randomUUID()
      :String(Date.now())+"-"+Math.random().toString(36).slice(2,10);
    try{localStorage.setItem(k,id)}catch(e){}
  }
  document.querySelectorAll('.login-device').forEach(function(f){f.value=id});
  var q=location.search,e=document.getElementById("e");
  function show(text){e.textContent=text;e.classList.remove('show');void e.offsetWidth;e.classList.add('show')}
  if(e){
    if(q.indexOf("limited=1")>=0)show("too many sign-in attempts — wait a minute and try again")
    else if(q.indexOf("blocked=1")>=0)show("this device has been blocked by the owner")
    else if(q.indexOf("toomany=1")>=0)show("this code is already in use on its maximum number of devices")
    else if(q.indexOf("wrong=1")>=0)show("wrong username or password")
  }
  // show-password toggle: the icon stays, only the field's type flips
  var pw=document.getElementById("login-password"),tog=document.getElementById("pw-toggle");
  if(pw&&tog){tog.addEventListener("click",function(){
    var showPw=pw.type==="password";pw.type=showPw?"text":"password";
    tog.setAttribute("aria-label",showPw?"hide password":"show password");
    tog.setAttribute("aria-pressed",showPw?"true":"false");
    tog.style.opacity=showPw?"1":"";pw.focus();
  });pw.addEventListener("keyup",function(){tog.style.opacity=pw.value?"":"0.55"});tog.style.opacity="0.55"}
  // caps lock is a silent villain on chromebook keyboards
  var caps=document.getElementById("caps"),pw2=document.getElementById("login-password");
  if(caps&&pw2){
    var cap=function(ev){caps.classList.toggle("show",!!(ev.getModifierState&&ev.getModifierState("CapsLock")))};
    pw2.addEventListener("keydown",cap);pw2.addEventListener("keyup",cap);pw2.addEventListener("blur",function(){caps.classList.remove("show")});
  }
  // the button tells you it heard you before the page goes anywhere
  var form=document.getElementById("account-login"),btn=document.getElementById("account-submit");
  if(form&&btn){form.addEventListener("submit",function(){
    btn.classList.add("sending");btn.disabled=true;btn.textContent="signing in";
  })}
})();
</script>
</body>
</html>`;

// Simple line icons for the header controls. Inline so they need no request
// and inherit the button's colour, and stroked rather than filled so they read
// at the same weight as the text beside them.
function navIcon(body: string): string {
  return `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" ` +
    `stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

const NAV_ICONS: Record<string, string> = {
  // four tiles
  apps: navIcon('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>'),
  // a gamepad
  games: navIcon('<path d="M7 12h4M9 10v4M15.5 11.5h.01M18 14h.01"/><rect x="2" y="6" width="20" height="12" rx="5"/>'),
  // sliders
  customize: navIcon('<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>'),
  // download into a tray, matching the tile control
  offline: navIcon('<path d="M12 4v10M8 10l4 4 4-4M4 20h16"/>'),
  // a key
  admin: navIcon('<circle cx="8" cy="12" r="4"/><path d="M12 12h9M17 12v4M20.5 12v3"/>'),
  // a bar chart
  stats: navIcon('<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>'),
  feedback: navIcon('<path d="M21 11a8 8 0 0 1-8 8H7l-4 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4zM7 8h10M7 12h7"/>'),
  // stacked drives
  storage: navIcon('<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>'),
};

// Apps live under /apps/<id>/ and get their own page at /apps. They are kept
// separate from GAMES so the two catalogues can never collide on a name, and
// so the offline downloader — which walks the top level of public/ — does not
// treat 400 MB of emulators as a game.
const APPS = [
  { id: "calculator", name: "Calculator", desc: "a calculator, nothing more", icon: false },
  { id: "etchasketch", name: "Etch A Sketch", desc: "draw, then shake to erase", icon: false },
  { id: "htmlcoder", name: "HTML Coder", desc: "write html, see it live", icon: false },
  { id: "zipopener", name: "Zip Opener", desc: "look inside a zip file", icon: false },
  { id: "weavesilk", name: "Weave Silk", desc: "draw symmetrical light", icon: false },
  { id: "fluidsim", name: "WebGL Fluids", desc: "smear colour through fluid", icon: false },
  { id: "thirtydollarwebsite", name: "Thirty Dollar Website", desc: "build beats out of emoji", icon: false },
  { id: "turbowarp", name: "TurboWarp", desc: "scratch, but much faster", icon: false },
  { id: "turbowarppkg", name: "TurboWarp Packager", desc: "turn a project into a page", icon: false },
  { id: "turbowarpunpkg", name: "TurboWarp Unpackager", desc: "pull a packaged project apart", icon: false },
  { id: "godoblocks", name: "GodoBlocks", desc: "block coding in godot", icon: false },
  { id: "ruffle", name: "Ruffle", desc: "run old flash files", icon: false },
  { id: "emulatorjs", name: "EmulatorJS", desc: "play console roms in a tab", icon: false },
  { id: "webretro", name: "webRetro", desc: "retroarch in the browser", icon: false },
  { id: "v86", name: "Virtual x86", desc: "boot linux or windows 98", icon: false },
  { id: "windows11", name: "Windows 11", desc: "a windows 11 lookalike", icon: false },
];

// Game data used to build the hub page dynamically on the server
const GAMES = [
  { id: "bitlife", name: "BitLife", desc: "live your best life", icon: true },
  { id: "chess", name: "Chess", desc: "classic 3D chess", icon: true },
  { id: "crossyroadspace", name: "Crossy Road Space", desc: "dodge the traffic", icon: true },
  { id: "geometrydash", name: "Geometry Dash", desc: "rhythm-based platformer", icon: true },
  { id: "geometrydashlite", name: "Geometry Dash Lite", desc: "jump to the beat", icon: true },
  { id: "spacewaves", name: "Space Waves", desc: "navigate the waves", icon: true },
  { id: "leveldevil", name: "Level Devil", desc: "tricky platformer", icon: true },
  { id: "stickmanhook", name: "Stickman Hook", desc: "swing and fly", icon: true },
  { id: "gladihoppers", name: "Gladihoppers", desc: "gladiator combat", icon: true },
  { id: "drifthunters", name: "Drift Hunters", desc: "drift and upgrade", icon: true },
  { id: "driftboss", name: "Drift Boss", desc: "drift to survive", icon: true },
  { id: "drivemad", name: "Drive Mad", desc: "crazy driving physics", icon: true },
  { id: "snowrider", name: "Snow Rider", desc: "sled down the hill, dodge the obstacles", icon: false },
  { id: "escaperoad", name: "Escape Road", desc: "outrun the cops", icon: true },
  { id: "escaperoad2city", name: "Escape Road City 2", desc: "lose the cops downtown", icon: false },
  { id: "escaperoad3", name: "Escape Road 3", desc: "the chase goes on", icon: true },
  { id: "skate3", name: "Skate 3", desc: "skate parks and tricks — WebGPU required", icon: false },
  { id: "ducklife1", name: "Duck Life 1", desc: "train your duck", icon: true },
  { id: "ducklife2", name: "Duck Life 2", desc: "world champion duck", icon: true },
  { id: "ducklife3", name: "Duck Life 3", desc: "evolution awaits", icon: true },
  { id: "ducklife4", name: "Duck Life 4", desc: "adventure continues", icon: true },
  { id: "ducklife5", name: "Duck Life 5", desc: "treasure hunt", icon: true },
  { id: "ducklife6", name: "Duck Life 6", desc: "space adventure", icon: true },
  { id: "rocketgoalio", name: "Rocket Goal IO", desc: "rocket-powered soccer", icon: true },
  { id: "motox3m", name: "MotoX3M", desc: "extreme bike stunts", icon: true },
  { id: "ojjyclient", name: "ojjyclient", desc: "custom client made by jonas:)", icon: true },
  { id: "subwayssurfersny", name: "Subway Surfers NY", desc: "surf the subway", icon: true },
  { id: "ngon", name: "NGON", desc: "physics shooter", icon: true },
  { id: "ovo", name: "OvO", desc: "precision platformer", icon: true },
  { id: "fallguys", name: "Fall Guys", desc: "stumble and survive", icon: true },
  { id: "retrobowl", name: "Retro Bowl", desc: "retro football fun", icon: true },
  { id: "gettingoverit", name: "Getting Over It", desc: "scratch edition", icon: true },
  { id: "coreball", name: "Coreball", desc: "pin the pins", icon: true },
  { id: "cookieclicker", name: "Cookie Clicker", desc: "click the cookie", icon: true },
  { id: "ojjyChess", name: "ojjyChess", desc: "chess.com-style chess", icon: true },
  { id: "resentclient", name: "Resent Client", desc: "eaglercraft pvp client", icon: true },
  { id: "basketrandom", name: "Basket Random", desc: "ragdoll basketball", icon: false },
  { id: "funnyshooter2", name: "Funny Shooter 2", desc: "ragdoll shooting chaos", icon: true },
  { id: "holeio", name: "Hole.io", desc: "swallow the whole city", icon: true },
  { id: "polytrack", name: "PolyTrack", desc: "low-poly time trials", icon: false },
  { id: "retrobowlcollege", name: "Retro Bowl College", desc: "coach the college team", icon: true },
  { id: "boxelrebound", name: "Boxel Rebound", desc: "bounce through the gaps", icon: true },
  { id: "chromedino", name: "Chrome Dino", desc: "the no-internet dinosaur", icon: false },
  { id: "clusterrush", name: "Cluster Rush", desc: "leap between the trucks", icon: true },
  { id: "cupcake2048", name: "Cupcake 2048", desc: "merge the cupcakes", icon: true },
  { id: "deathrun3d", name: "Death Run 3D", desc: "dodge the neon walls", icon: true },
  { id: "doodlejump", name: "Doodle Jump", desc: "bounce ever upward", icon: true },
  { id: "flappybird", name: "Flappy Bird", desc: "mind the pipes", icon: true },
  { id: "hexgl", name: "HexGL", desc: "futuristic hover racing", icon: true },
  { id: "2048", name: "2048", desc: "slide tiles, double them, chase 2048", icon: true },
  { id: "angrybirds", name: "Angry Birds", desc: "fling birds at pig forts", icon: false },
  { id: "astray", name: "Astray", desc: "roll a marble through a 3D maze", icon: false },
  { id: "cubefield", name: "Cubefield", desc: "weave through an endless field of blocks", icon: true },
  { id: "cuttherope", name: "Cut the Rope", desc: "slice ropes to feed the little monster", icon: true },
  { id: "edgesurf", name: "Edge Surf", desc: "the surfing game hidden in edge", icon: true },
  { id: "getawayshootout", name: "Getaway Shootout", desc: "wobble to the escape, two players on one keyboard", icon: true },
  { id: "googlesnake", name: "Google Snake", desc: "the snake from the google doodle", icon: true },
  { id: "hextris", name: "Hextris", desc: "tetris, but it spins on a hexagon", icon: true },
  { id: "houseofhazards", name: "House of Hazards", desc: "booby-trap the house against your friends", icon: true },
  { id: "idlebreakout", name: "Idle Breakout", desc: "buy balls, break bricks, never stop", icon: true },
  { id: "minesweeper", name: "Minesweeper", desc: "flag the mines, don't click one", icon: true },
  { id: "pacman", name: "Pac-Man", desc: "eat the dots, dodge the ghosts", icon: true },
  { id: "paperio2", name: "Paper.io 2", desc: "claim territory without getting cut off", icon: true },
  { id: "rollyvortex", name: "Rolly Vortex", desc: "roll down a tunnel through the gaps", icon: true },
  { id: "rooftopsnipers", name: "Rooftop Snipers", desc: "one button, one roof, knock them off", icon: true },
  { id: "sandboxels", name: "Sandboxels", desc: "a falling-sand sandbox with hundreds of elements", icon: true },
  { id: "slope", name: "Slope", desc: "keep the ball on the neon track", icon: true },
  { id: "solitaire", name: "Solitaire", desc: "klondike, the one from every office computer", icon: false },
  { id: "stacktower", name: "Stack", desc: "time each block to build the tallest tower", icon: true },
  { id: "tetris", name: "Tetris", desc: "the original block puzzle", icon: false },
  { id: "thereisnogame", name: "There Is No Game", desc: "a game that insists it isn't one", icon: true },
  { id: "timeshooter3", name: "Time Shooter 3", desc: "time only moves when you do", icon: true },
  { id: "tinyfishing", name: "Tiny Fishing", desc: "cast deeper, upgrade, catch bigger fish", icon: false },
  { id: "tunnelrush", name: "Tunnel Rush", desc: "hurtle down a tunnel of obstacles", icon: true },
  { id: "worldshardestgame", name: "World's Hardest Game 2", desc: "it is not being modest", icon: true },
  { id: "adarkroom", name: "A Dark Room", desc: "a text survival game that slowly opens up", icon: true },
  { id: "amongus", name: "Among Us", desc: "find the impostor on the ship", icon: false },
  { id: "awesometanks2", name: "Awesome Tanks 2", desc: "upgrade your tank, level the arena", icon: true },
  { id: "baldisbasics", name: "Baldi's Basics", desc: "answer the maths, then run", icon: true },
  { id: "cellmachine", name: "Cell Machine", desc: "build machines out of cells to survive", icon: true },
  { id: "doctoracorn2", name: "Doctor Acorn 2", desc: "physics puzzles for a rolling acorn", icon: true },
  { id: "evilglitch", name: "Evil Glitch", desc: "a tiny, very fast arcade shooter", icon: true },
  { id: "factoryballs", name: "Factory Balls Forever", desc: "dress the ball to match the order", icon: true },
  { id: "finalearth2", name: "The Final Earth 2", desc: "build a city on a tiny planet", icon: true },
  { id: "happyhop", name: "Happy Hop", desc: "hop along the blocks, don't miss", icon: true },
  { id: "happywheels", name: "Happy Wheels", desc: "ragdoll obstacle courses that go badly", icon: false },
  { id: "justoneboss", name: "Just One Boss", desc: "one boss, many phases", icon: true },
  { id: "minecraftclassic", name: "Minecraft Classic", desc: "the 2009 version, in the browser", icon: false },
  { id: "ministilts", name: "Mini Stilts", desc: "balance higher and higher on stilts", icon: true },
  { id: "pixelcave", name: "Pixel Cave", desc: "a tight one-screen platformer", icon: true },
  { id: "pushthesquare", name: "Push the Square", desc: "shove the square where it belongs", icon: true },
  { id: "rollingforests", name: "Rolling Forests", desc: "roll through the woods without stopping", icon: true },
  { id: "shortlife2", name: "Short Life 2", desc: "get through the traps mostly intact", icon: false },
  { id: "sliceofsasha", name: "Slice of Sasha", desc: "slice everything that flies past", icon: false },
  { id: "slope2", name: "Slope 2", desc: "the neon slope, faster", icon: false },
  { id: "sortthecourt", name: "Sort the Court", desc: "rule a kingdom with yes and no", icon: true },
  { id: "stickmandismount", name: "Stickman Dismount", desc: "crash a stickman as spectacularly as possible", icon: false },
  { id: "stickmangolf", name: "Stickman Golf", desc: "golf across platforms in one shot", icon: true },
  { id: "supermario64", name: "Super Mario 64", desc: "the whole N64 game, in the browser", icon: true },
  { id: "templerun2", name: "Temple Run 2", desc: "run, turn, and don't look back", icon: true },
  { id: "towermaster", name: "Tower Master", desc: "stack the tower as high as it will go", icon: true },
  { id: "tubejumpers", name: "Tube Jumpers", desc: "knock your friends off the tubes", icon: true },
  { id: "unfold2", name: "Unfold 2", desc: "fold the shape back into place", icon: true },
  { id: "wolf3d", name: "Wolfenstein 3D", desc: "the original first-person shooter", icon: true },
  { id: "worldshardestgame1", name: "World's Hardest Game", desc: "the one that started it", icon: true },
  { id: "xtrialracing", name: "X Trial Racing", desc: "ride the bike over impossible hills", icon: true },
  ...additionalGames,
];

// One place to turn a game or app id into its display name, for the stats
// pages. Built from the catalogues so it can never drift from them.
for (const g of GAMES) GAME_NAMES[g.id] = g.name;
for (const a of APPS) GAME_NAMES[a.id] = a.name;
function gameName(id: string): string { return GAME_NAMES[id] || id; }
const HAS_ICON: Record<string, boolean> = {};
for (const g of GAMES) HAS_ICON[g.id] = g.icon;
for (const a of APPS) HAS_ICON[a.id] = a.icon;

async function profileStats(code: string) {
  const stats = await statistics.summary(code);
  return { ...stats, games: stats.games.map(g => ({ ...g, name: gameName(g.game),
    iconUrl: HAS_ICON[g.game] ? iconUrl(g.game) : "", path: APPS.some(a => a.id === g.game) ? `/apps/${g.game}/` : `/${g.game}/` })),
    top: stats.top ? { ...stats.top, name: gameName(stats.top.game) } : null };
}

// The apps page. Deliberately the same shell as the hub — same stylesheet,
// same theme and cloak scripts, same card markup — so a theme, a disguise or a
// density setting applies to both without any extra work. Apps have no
// favourites and no offline downloads, so they get neither control.
// The admin panel. Same shell as the hub so it inherits the theme, and the
// same cm-* card styles the other panels use. All of its data comes from
// /api/admin/state; nothing about who has access is baked into the HTML.
function buildAdminPage(token: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>admin</title>
<link rel="stylesheet" href="/theme.css">
${THEME_SCRIPT}
${CLOAK_SCRIPT}
<link rel="stylesheet" href="/hub.css">
<meta name="theme-color" content="#0a1628">
<style>
.ad{max-width:940px;margin:0 auto;padding:0 1.5rem 4rem}
.ad h2{font-size:1.05rem;font-weight:500;color:var(--text);margin:2.2rem 0 .3rem;letter-spacing:.02em}
.ad h2:first-child{margin-top:.5rem}
.ad .sub{font-size:.82rem;color:var(--faint);margin-bottom:1rem}
.ad .dim{color:var(--faint);font-size:.8rem}
.ad .on{color:var(--ok)}

/* The panel styles its own controls. It used to borrow .stg-btn from the
   header, which is positioned and coloured for a corner of the hub and
   disappeared against the panel's background. */
.ad-btn{font-family:inherit;font-size:.85rem;line-height:1;cursor:pointer;
border-radius:10px;padding:10px 16px;border:1px solid var(--border);
background:var(--bg3);color:var(--text2);
transition:background .2s,border-color .2s,color .2s}
.ad-btn:hover{background:var(--border);border-color:var(--accent);color:var(--text)}
.ad-btn.primary{background:var(--accent);border-color:var(--accent);color:var(--onaccent);font-weight:500}
.ad-btn.primary:hover{filter:brightness(1.08)}
.ad-btn.small{padding:5px 11px;font-size:.76rem;border-radius:8px}
.ad-btn.danger{color:var(--danger);border-color:var(--danger-bd);background:var(--danger-bg)}

.ad input[type=text],.ad input[type=number]{background:var(--bg);border:1px solid var(--border);
border-radius:10px;padding:10px 12px;color:var(--text);font:inherit;font-size:.88rem;outline:none}
.ad input[type=text]:focus,.ad input[type=number]:focus{border-color:var(--accent)}
.ad input[type=number]{width:4.5rem}

.ad .card{background:var(--bg2);border:1px solid var(--border);border-radius:14px;
padding:1.1rem 1.2rem;margin-bottom:.8rem}
.ad .row{display:flex;gap:9px;flex-wrap:wrap;align-items:center}
.ad .spread{justify-content:space-between}

/* the freshly minted code */
.ad .new{background:var(--bg3);border:1px solid var(--accent);border-radius:14px;
padding:1.2rem 1.3rem;margin:1rem 0;display:none}
.ad .new.show{display:block;animation:fin .3s ease}
.ad .new code{display:block;font-size:1.6rem;letter-spacing:.08em;color:var(--text);
margin:.6rem 0;user-select:all;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}

.ad .who{color:var(--text);font-size:.95rem;font-weight:500}
.ad .tag{display:inline-block;font-size:.68rem;padding:2px 8px;border-radius:999px;
border:1px solid var(--border);color:var(--dim);background:var(--bg3);vertical-align:middle}
.ad .tag.warn{color:var(--warn);border-color:color-mix(in srgb,var(--warn) 45%,transparent)}
.ad .tag.bad{color:var(--danger);border-color:var(--danger-bd);background:var(--danger-bg)}
.ad .tag.ok{color:var(--ok);border-color:color-mix(in srgb,var(--ok) 40%,transparent)}
.ad .gone{color:var(--faint);text-decoration:line-through}

.ad .devs{margin-top:.9rem;border-top:1px solid var(--border);padding-top:.8rem;display:none}
.ad .devs.open{display:block}
.ad .dev{display:flex;gap:.7rem;align-items:center;justify-content:space-between;
padding:.5rem 0;border-bottom:1px solid color-mix(in srgb,var(--border) 55%,transparent);flex-wrap:wrap}
.ad .dev:last-child{border-bottom:none}
.ad .dev-m{font-size:.78rem;color:var(--dim)}

.ad table{width:100%;border-collapse:collapse;font-size:.85rem}
.ad th{text-align:left;font-weight:500;color:var(--faint);font-size:.74rem;
letter-spacing:.04em;padding:0 .7rem .5rem 0;border-bottom:1px solid var(--border)}
.ad td{padding:.55rem .7rem .55rem 0;border-bottom:1px solid var(--border);color:var(--text2)}
.ad tr:last-child td{border-bottom:none}
.ad .bar{height:6px;background:var(--bg3);border-radius:3px;overflow:hidden;min-width:60px}
.ad .bar i{display:block;height:100%;background:var(--accent)}
.ad .note{font-size:.78rem;color:var(--faint);margin-top:.7rem;line-height:1.5}
.ad .live{display:flex;flex-direction:column;gap:.45rem;min-height:1.4rem}
.ad .nowrow{background:var(--bg2);border:1px solid var(--border);border-radius:10px;padding:.55rem .8rem;font-size:.9rem}
.ad .nowrow .on{margin-right:.35rem}

/* ---- motion: a first-paint wave, a heartbeat for live dots ----
   hub.css supplies the easing tokens; the .enter class is added by
   admin.js for exactly one render so re-renders land still. */
@keyframes row-in{from{opacity:0;transform:translateY(10px)}}
@keyframes pulse{50%{opacity:.35}}
@keyframes pop-in{from{opacity:0;transform:scale(.9)}}
.ad.enter>*{animation:row-in .45s var(--ease-out) both;animation-delay:calc(min(var(--i,9),9)*60ms)}
.ad .on{animation:pulse 2.2s var(--ease-io) infinite;color:var(--ok)}
.ad .card{transition:border-color var(--dur-2) var(--ease-standard)}
.ad table tbody tr{transition:background var(--dur-2) var(--ease-standard)}
.ad table tbody tr:hover{background:color-mix(in srgb,var(--bg3) 45%,transparent)}
.ad .new.show{animation:pop-in .5s var(--ease-spring) both}

</style>
</head>
<body data-scope="admin" data-token="${token}">
<header><h1>admin</h1><p>who has access, what they're playing, and which devices they use</p>
<div class="hdr-btns"><a class="stg-btn" href="/hub?token=${token}">${NAV_ICONS.games}back</a></div></header>
<div class="ad" id="ad">loading...</div>
${ANTI_INSPECT}
<script src="/admin.js"></script>
<script src="/bg.js"></script>
</body>
</html>`;
}

function buildAppsPage(token: string): string {
  const cards = APPS.map((a, index) => {
    const iconHtml = a.icon
      ? renderIcon(`app-${a.id}`, a.name, index)
      : monogram(a.name);
    return `<a href="/apps/${a.id}/" class="gc" data-n="${a.id}" style="--i:${index}">${iconHtml}<h2>${a.name}</h2><p>${a.desc}</p></a>`;
  }).join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>ojjy's apps</title>
<link rel="stylesheet" href="/theme.css">
${THEME_SCRIPT}
${CLOAK_SCRIPT}
<link rel="stylesheet" href="/hub.css">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0a1628">
</head>
<body data-scope="app" data-token="${token}">
<header><h1>ojjy's apps</h1><p>tools and emulators, ${APPS.length} of them</p><div class="hdr-btns"><a class="stg-btn" href="/hub?token=${token}">${NAV_ICONS.games}games</a><a class="stg-btn" href="/feedback?token=${token}">${NAV_ICONS.feedback}ideas &amp; reports</a><button type="button" class="stg-btn" onclick="openCZ()">${NAV_ICONS.customize}customize</button><button type="button" class="stg-btn" onclick="window.__hubOffline&&window.__hubOffline.open()">${NAV_ICONS.offline}offline</button></div></header>
<main>
<input type="text" class="sr" id="s" placeholder="search ${APPS.length} apps..." autocomplete="off" aria-label="search apps">
<div class="gg" id="g">${cards}</div>
</main>
<footer>made by Jonas Lee</footer>
<div class="cm-ov" id="cz-ov"><div class="cm" id="cz"></div></div>
${ANTI_INSPECT}
<script>
var _t='${token}';
document.querySelectorAll('.gc').forEach(function(c){c.addEventListener('click',function(e){e.preventDefault();var u=window.location.origin+c.getAttribute('href')+'?token='+_t;if(window.__hubCloak)window.__hubCloak.openIframe(u,true);else window.location.href=u})});
</script>
<script src="/theme-presets.js"></script>
<script src="/themes.js"></script>
<script src="/hub-ui.js"></script>
<script src="/cloak.js"></script>
<script src="/offline.js"></script>
<script src="/bg.js"></script>
</body>
</html>`;
}

// A stand-in for a game with no icon file. Two letters from its name over a
// colour derived from that same name, so it is stable between renders and two
// neighbouring cards rarely match. Marked aria-hidden because the card's <h2>
// already says the name — a screen reader should not hear it twice.
function monogram(name: string): string {
  const letters = name.replace(/[^A-Za-z0-9 ]/g, "").split(/\s+/).filter(Boolean);
  const text = (letters.length > 1
    ? letters[0][0] + letters[1][0]
    : (letters[0] || "?").slice(0, 2)).toUpperCase();
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return `<span class="mg" aria-hidden="true" style="--mg:${hash % 360}deg">${text}</span>`;
}

function iconUrl(id: string): string {
  const icons = iconManifest.icons as Record<string, { webp: string }>;
  return icons[id]?.webp || `/icons/${id}.png`;
}

function renderIcon(id: string, name: string, index: number): string {
  const webp = iconUrl(id);
  // Load the first two rows immediately; leave off-screen cards lazy. The PNG
  // remains a fallback for browsers that cannot decode WebP.
  const image = `<img src="/icons/${id}.png" alt="${name}" width="64" height="64" ` +
    `loading="${index < 6 ? "eager" : "lazy"}" fetchpriority="${index < 3 ? "high" : "auto"}" decoding="async">`;
  return webp.endsWith(".webp")
    ? `<picture><source srcset="${webp}" type="image/webp">${image}</picture>`
    : image;
}

function buildMePage(token: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>my stats</title>
<link rel="stylesheet" href="/theme.css">
${THEME_SCRIPT}
${CLOAK_SCRIPT}
<link rel="stylesheet" href="/hub.css">
<meta name="theme-color" content="#0a1628">
<style>
.me{max-width:820px;margin:0 auto;padding:0 1.5rem 4rem}
.me h2{font-size:1.05rem;font-weight:500;color:var(--text);margin:2rem 0 .8rem;letter-spacing:.02em}
.me .tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:1rem;margin-bottom:.5rem}
.me .tile{background:var(--bg2);border:1px solid var(--border);border-radius:14px;padding:1.2rem 1.3rem}
.me .tile .n{font-size:1.9rem;font-weight:300;color:var(--text);line-height:1.1;letter-spacing:.01em}
.me .tile .l{font-size:.78rem;color:var(--faint);margin-top:.35rem;letter-spacing:.03em}
.me .list{display:flex;flex-direction:column;gap:.5rem}
.me .g{display:flex;align-items:center;gap:.9rem;background:var(--bg2);border:1px solid var(--border);
border-radius:12px;padding:.7rem .9rem}
.me .g img,.me .g .mg{width:38px;height:38px;border-radius:9px;flex:none;margin:0}
.me .g .mg{font-size:.9rem}
.me .g .info{flex:1;min-width:0}
.me .g .gn{color:var(--text);font-size:.92rem;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.me .g .gm{font-size:.76rem;color:var(--dim);margin-top:.15rem}
.me .g .time{color:var(--accent);font-size:.9rem;font-weight:500;flex:none}
.me .bar{height:5px;background:var(--bg3);border-radius:3px;overflow:hidden;margin-top:.4rem}
.me .bar i{display:block;height:100%;background:var(--accent)}
.me .empty{color:var(--faint);font-size:.9rem;padding:1.5rem 0}
/* motion: tiles rise in a capped wave, bars grow from the left, rows
   follow; the numbers count up from zero under me.js */
@keyframes tile-in{from{opacity:0;transform:translateY(14px)}}
@keyframes row-in{from{opacity:0;transform:translateY(8px)}}
@keyframes bar-in{from{transform:scaleX(0)}}
.me h2{animation:row-in .45s cubic-bezier(.16,1,.3,1) both}
.me .tile{animation:tile-in .5s cubic-bezier(.16,1,.3,1) both;animation-delay:calc(min(var(--i,0),10)*60ms);
  transition:border-color .2s cubic-bezier(.4,0,.2,1),transform .2s cubic-bezier(.16,1,.3,1),box-shadow .2s cubic-bezier(.4,0,.2,1)}
.me .tile:hover{border-color:var(--accent);transform:translateY(-2px);box-shadow:0 6px 20px color-mix(in srgb,var(--accent) 14%,transparent)}
.me .g{animation:row-in .45s cubic-bezier(.16,1,.3,1) both;animation-delay:calc(min(var(--i,0),18)*35ms + .25s)}
.me .bar i{transform-origin:left;animation:bar-in .7s cubic-bezier(.16,1,.3,1) both;animation-delay:calc(min(var(--i,0),20)*45ms + .4s)}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-delay:0s!important;transition-duration:.01ms!important;transition-delay:0s!important}}
</style>
</head>
<body data-scope="me" data-token="${token}">
<header><h1>my stats</h1><p id="me-hi">your time on the hub</p>
<div class="hdr-btns"><a class="stg-btn" href="/hub?token=${token}">${NAV_ICONS.games}back</a><a class="stg-btn" href="/profile?token=${token}">my profile</a><a class="stg-btn" href="/account?token=${token}">my account</a></div></header>
<div class="me" id="me">loading…</div>
${ANTI_INSPECT}
<script src="/me.js"></script>
<script src="/bg.js"></script>
</body>
</html>`;
}

function buildProfilePage(token: string, page: "people" | "profile" | "account", username = ""): string {
  const title = { people: "people on the hub", profile: "player profile", account: "my account" }[page];
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${title}</title><link rel="stylesheet" href="/theme.css">${THEME_SCRIPT}${CLOAK_SCRIPT}
<link rel="stylesheet" href="/hub.css"><link rel="stylesheet" href="/profiles.css"></head>
<body data-scope="${page}" data-token="${token}" data-username="${username}">
<header><h1>${title}</h1><p>your games, your profile, your community</p><nav class="hdr-btns" aria-label="account navigation">
<a class="stg-btn" href="/hub?token=${token}">${NAV_ICONS.games}hub</a>
<a class="stg-btn" href="/profile?token=${token}">my profile</a>
<a class="stg-btn" href="/people?token=${token}">people</a>
<a class="stg-btn" href="/account?token=${token}">edit account</a>
<a class="stg-btn" href="/me?token=${token}">${NAV_ICONS.stats}my stats</a></nav></header>
<main class="pf-page" id="profile-root"><p role="status">loading…</p></main>
${ANTI_INSPECT}<script src="/bg.js"></script><script src="/cloak.js"></script><script src="/profiles.js"></script></body></html>`;
}

function buildFeedbackPage(token: string): string {
  const options = (entries: typeof GAMES) => entries.slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((g) => `<option value="${g.id}">${g.name}</option>`).join("");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>suggestions &amp; reports</title>
<link rel="stylesheet" href="/theme.css">
${THEME_SCRIPT}
${CLOAK_SCRIPT}
<link rel="stylesheet" href="/hub.css">
</head>
<body data-scope="feedback" data-token="${token}">
<header><h1>suggestions &amp; reports</h1><p>help make the hub better</p>
<div class="hdr-btns"><a class="stg-btn" href="/hub?token=${token}">${NAV_ICONS.games}back to the hub</a></div></header>
<main class="fb-page">
<form id="fb-form" class="fb-card">
<p class="fb-intro">got an idea, found a broken game, or want something added? send it to Jonas here.</p>
<fieldset id="fb-fields">
<label for="fb-name">your name (required)</label>
<input id="fb-name" name="name" type="text" required maxlength="60" placeholder="enter your name" autocomplete="name">
<label for="fb-kind">what would you like to send?</label>
<select id="fb-kind" name="kind">
<option value="idea">suggest an idea for the hub</option>
<option value="bug">report a game that isn't working</option>
<option value="game">request a new game</option>
</select>
<div id="fb-game-field" hidden>
<label for="fb-game">which game or app?</label>
<select id="fb-game" name="game" disabled>
<option value="">choose one…</option>
<optgroup label="games">${options(GAMES)}</optgroup>
<optgroup label="apps">${options(APPS)}</optgroup>
</select>
</div>
<label for="fb-title" id="fb-title-label">your idea</label>
<input id="fb-title" name="title" type="text" required minlength="3" maxlength="100" placeholder="a short summary of your idea" autocomplete="off">
<label for="fb-details" id="fb-details-label">more details (optional)</label>
<textarea id="fb-details" name="details" rows="6" maxlength="2000" placeholder="how would it work? what would make the hub better?" aria-describedby="fb-count"></textarea>
<div id="fb-count" class="fb-hint">0 / 2,000</div>
<p class="fb-hint">sent privately to the hub's admin inbox. you need an internet connection to submit.</p>
<button class="fb-submit" type="submit" id="fb-submit">send suggestion</button>
</fieldset>
<p id="fb-message" class="fb-message" role="status" aria-live="polite"></p>
<a id="fb-login" class="fb-login" href="/login" hidden>sign in again</a>
</form>
</main>
${ANTI_INSPECT}
<script src="/bg.js"></script>
<script src="/feedback.js"></script>
</body>
</html>`;
}

function buildHubPage(token: string, admin = false, account = ""): string {
  const cards = GAMES.map((g, index) => {
    const iconHtml = g.icon
      ? renderIcon(g.id, g.name, index)
      : monogram(g.name);
    // --i is the stagger index for the entrance animation in hub.css.
    return `<a href="/${g.id}/" class="gc" data-n="${g.id}" style="--i:${index}"><button type="button" class="sb" data-g="${g.id}" aria-pressed="false" aria-label="add ${g.name} to favourites">&#9734;</button>${iconHtml}<h2>${g.name}</h2><p>${g.desc}</p></a>`;
  }).join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>ojjy's game hub</title>
<link rel="stylesheet" href="/theme.css">
${THEME_SCRIPT}
${CLOAK_SCRIPT}
<link rel="stylesheet" href="/hub.css">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0a1628">
</head>
<body data-scope="game" data-token="${token}" data-account="${account}">
<div class="wc-ov" id="wc"><div class="wc">
<h2>welcome</h2>
<p>This site took days of dedication, hard work, and effort to make. Please don't take it for granted.</p>
<p class="wc-by">— Jonas</p>
<button type="button" class="wc-btn" onclick="document.getElementById('wc').classList.remove('show')">got it</button>
</div></div>
<script>
// Shown once per browser, right when the hub opens.
(function(){try{if(!localStorage.getItem('hub_welcomed')){
  var w=document.getElementById('wc');if(w)w.classList.add('show');
  localStorage.setItem('hub_welcomed','1');}}catch(e){
  var w2=document.getElementById('wc');if(w2)w2.classList.add('show');}})();
</script>
<header><h1>ojjy's game hub</h1><p>a collection of games, made by jonas:)</p><div class="hdr-btns">${admin ? `<a class="stg-btn" href="/admin?token=${token}">${NAV_ICONS.admin}admin</a>` : ""}<a class="stg-btn" href="/profile?token=${token}">my profile</a><a class="stg-btn" href="/people?token=${token}">people</a><a class="stg-btn" href="/account?token=${token}">my account</a><a class="stg-btn" href="/me?token=${token}">${NAV_ICONS.stats}my stats</a><a class="stg-btn" href="/apps?token=${token}">${NAV_ICONS.apps}apps</a><a class="stg-btn" href="/feedback?token=${token}">${NAV_ICONS.feedback}ideas &amp; reports</a><button type="button" class="stg-btn" onclick="openCZ()">${NAV_ICONS.customize}customize</button><button type="button" class="stg-btn" onclick="window.__hubOffline&&window.__hubOffline.open()">${NAV_ICONS.offline}offline</button><button type="button" class="stg-btn" onclick="openCM()">${NAV_ICONS.storage}storage</button><button type="button" class="stg-btn" onclick="window.__hubLogout&&window.__hubLogout(this)">sign out</button></div></header>
<main>
<input type="text" class="sr" id="s" placeholder="search ${GAMES.length} games..." autocomplete="off" aria-label="search games">
<div class="gg" id="g">${cards}</div>
</main>
<footer>made by Jonas Lee</footer>
<div class="cm-ov" id="cm-ov"><div class="cm" id="cm"></div></div>
<div class="cm-ov" id="cz-ov"><div class="cm" id="cz"></div></div>
${ANTI_INSPECT}
<script src="/bg.js"></script>
<script>
var _t='${token}';
var _favKey=document.body.dataset.account?'hub_favorites:'+document.body.dataset.account:'favorites';
var _0x=[JSON.parse(localStorage.getItem(_favKey)||'[]'),document.getElementById('g'),document.getElementById('s'),[].slice.call(document.querySelectorAll('.gc')).map(function(c){return c.dataset.n})];
function _r(){document.querySelectorAll('.sb').forEach(function(b){var c=b.closest('.gc'),n=c.dataset.n,t=(c.querySelector('h2')||{}).textContent||n,f=_0x[0].includes(n);if(f){b.classList.add('a');b.innerHTML='\\u2605'}else{b.classList.remove('a');b.innerHTML='\\u2606'}b.setAttribute('aria-pressed',f?'true':'false');b.setAttribute('aria-label',(f?'remove ':'add ')+t+(f?' from favourites':' to favourites'))})}
function _s(){var c=[].slice.call(_0x[1].children);var o=_0x[3];c.sort(function(a,b){var af=_0x[0].includes(a.dataset.n)?0:1;var bf=_0x[0].includes(b.dataset.n)?0:1;if(af!==bf)return af-bf;return o.indexOf(a.dataset.n)-o.indexOf(b.dataset.n)});c.forEach(function(x){_0x[1].appendChild(x)})}
document.querySelectorAll('.sb').forEach(function(b){b.addEventListener('click',function(e){e.preventDefault();e.stopPropagation();var n=b.dataset.g,i=_0x[0].indexOf(n);if(i>=0)_0x[0].splice(i,1);else _0x[0].push(n);localStorage.setItem(_favKey,JSON.stringify(_0x[0]));_r();_s();document.dispatchEvent(new CustomEvent('hub-favorite-change',{detail:{game:n,favorite:i<0}}))})});
document.querySelectorAll('.gc').forEach(function(c){c.addEventListener('click',function(e){if(e.target.closest('.sb')||e.target.closest('.ob'))return;e.preventDefault();var u=window.location.origin+c.getAttribute('href')+'?token='+_t;if(window.__hubCloak)window.__hubCloak.openIframe(u,true);else window.location.href=u})});

_r();_s();
var _km={
'favorites':'hub favorites','ojjychess_token':'ojjyChess','hub_theme':'hub settings',
'CookieClickerGame':'Cookie Clicker','CookieClickerGameBeta':'Cookie Clicker','CookieClickerGameBetaDungeons':'Cookie Clicker','CookieClickerGameOld':'Cookie Clicker','CookieClickerGamev10466':'Cookie Clicker',
'startup-time':'Drive Mad',
'pokiMigrated':'Crossy Road Space','crossyScore':'Crossy Road Space','currentWorld':'Crossy Road Space','selectedChar':'Crossy Road Space','hasPlayedBefore':'Crossy Road Space','giftsGiven':'Crossy Road Space','coins':'Crossy Road Space','first_round_finished':'Crossy Road Space','unlockedCharacters':'Crossy Road Space','highScore':'Crossy Road Space','totalCoins':'Crossy Road Space',
'minilogSettings':'Geometry Dash','minilog':'Geometry Dash',
'localSettings':'NGON',
'__c2save':'OvO'
};
var _kp=[['CookieClicker','Cookie Clicker'],['subway.','Subway Surfers NY'],['subsurf','Subway Surfers NY']];
function _gn(k){if(_km[k])return _km[k];if(k.startsWith('_ts_'))return null;for(var i=0;i<_kp.length;i++){if(k.indexOf(_kp[i][0])>=0)return _kp[i][1]}return null}
function _sz(b){if(b<1024)return b+' B';if(b<1048576)return(b/1024).toFixed(1)+' KB';return(b/1048576).toFixed(1)+' MB'}
function _ago(ts){if(!ts)return'unknown';var d=Date.now()-ts,s=Math.floor(d/1000),m=Math.floor(s/60),h=Math.floor(m/60),dy=Math.floor(h/24);if(dy>0)return dy+'d ago';if(h>0)return h+'h ago';if(m>0)return m+'m ago';return'just now'}
var _cim={'_C2SaveStates':'OvO','localforage':'OvO','IDBFS':'Space Waves','firebaseLocalStorageDb':'Rocket Goal IO','hub_prefs':'hub settings'};
var _cip=[['eagler','ojjyClient'],['_EaS','ojjyClient'],['EaglerSP','ojjyClient'],['c3offline','Fall Guys'],['construct','Fall Guys']];
function _cin(n){if(_cim[n])return _cim[n];for(var i=0;i<_cip.length;i++){if(n.indexOf(_cip[i][0])>=0)return _cip[i][1]}return null}
function _buildGroups(cb){
var groups={};
function grp(name){if(!groups[name])groups[name]={name:name,ls:[],lsSize:0,lsKeys:[],caches:[],idbs:[],lastSaved:null};return groups[name]}
var total=0;
for(var i=0;i<localStorage.length;i++){
var k=localStorage.key(i);if(k.startsWith('_ts_'))continue;
var gname=_gn(k);
var v=localStorage.getItem(k)||'';var sz=k.length+v.length;
var ts=localStorage.getItem('_ts_'+k);ts=ts?parseInt(ts):null;
var g=grp(gname||'other');
g.ls.push(k);g.lsSize+=sz;g.lsKeys.push(k);
if(ts&&(!g.lastSaved||ts>g.lastSaved))g.lastSaved=ts;
total+=sz;
}
var scanC=new Promise(function(res){
if(!window.caches){res([]);return}
caches.keys().then(function(names){res(names)}).catch(function(){res([])});
});
var scanI=new Promise(function(res){
if(!indexedDB.databases){res([]);return}
indexedDB.databases().then(function(dbs){res(dbs)}).catch(function(){res([])});
});
Promise.all([scanC,scanI]).then(function(r){
var cNames=r[0],iDbs=r[1];
cNames.forEach(function(n){var gname=_cin(n);var g=grp(gname||n);g.caches.push(n)});
iDbs.forEach(function(db){var gname=_cin(db.name);var g=grp(gname||db.name);g.idbs.push(db.name)});
var sorted=Object.values(groups).sort(function(a,b){return b.lsSize-a.lsSize});
cb(sorted,total);
});
}
function renderCM(){_buildGroups(function(groups,total){
var el=document.getElementById('cm');
var h='<div class="cm-hd"><h2>storage manager</h2><button onclick="closeCM()">&times;</button></div>';
h+='<div class="cm-sum">'+_sz(total)+' total across '+groups.length+' items</div>';
if(groups.length===0){h+='<div class="cm-empty">no cached data found</div>';el.innerHTML=h;return}
window._cmGroups=groups;
groups.forEach(function(g,i){
h+='<div class="cm-it"><div class="cm-it-hd"><span class="cm-it-name">'+g.name+'</span><button class="cm-it-btn" onclick="clearGroup('+i+')">clear</button></div>';
h+='<div class="cm-it-meta">';
if(g.lsSize>0)h+='<span>'+_sz(g.lsSize)+'</span>';
h+='<span>'+_ago(g.lastSaved)+'</span>';
h+='</div>';
var tags=[];
if(g.ls.length>0)tags.push(g.ls.length+' local storage key'+(g.ls.length>1?'s':''));
if(g.caches.length>0)tags.push(g.caches.length+' cache'+(g.caches.length>1?'s':''));
if(g.idbs.length>0)tags.push(g.idbs.length+' database'+(g.idbs.length>1?'s':''));
h+='<div class="cm-it-tags">'+tags.map(function(t){return'<span class="cm-tag">'+t+'</span>'}).join('')+'</div>';
var allKeys=g.lsKeys.concat(g.caches.map(function(c){return'cache: '+c})).concat(g.idbs.map(function(d){return'db: '+d}));
if(allKeys.length>0)h+='<div class="cm-it-keys">'+allKeys.join(', ')+'</div>';
h+='</div>';
});
h+='<hr class="cm-sep"><div class="cm-da"><button onclick="clearAll()">clear all data</button></div>';
el.innerHTML=h;
})}
function clearGroup(i){var g=window._cmGroups[i];if(!g)return;
g.ls.forEach(function(k){localStorage.removeItem(k);localStorage.removeItem('_ts_'+k)});
g.caches.forEach(function(n){caches.delete(n)});
g.idbs.forEach(function(n){try{indexedDB.deleteDatabase(n)}catch(e){}});
if(g.name==='hub favorites'){_0x[0]=[];_r();_s()}
renderCM();}
function clearAll(){for(var i=localStorage.length-1;i>=0;i--)localStorage.removeItem(localStorage.key(i));_0x[0]=[];_r();_s();if(window.caches)caches.keys().then(function(n){n.forEach(function(k){caches.delete(k)})});if(indexedDB.databases)indexedDB.databases().then(function(dbs){dbs.forEach(function(db){try{indexedDB.deleteDatabase(db.name)}catch(e){}})});renderCM()}
function openCM(){document.getElementById('cm-ov').classList.add('open');renderCM()}
function closeCM(){document.getElementById('cm-ov').classList.remove('open')}
document.getElementById('cm-ov').addEventListener('click',function(e){if(e.target===this)closeCM()});
</script>
<script src="/account-favorites.js"></script>
<script src="/theme-presets.js"></script>
<script src="/themes.js"></script>
<script src="/hub-ui.js"></script>
<script src="/cloak.js"></script>
<script src="/offline.js"></script>
</body>
</html>`;
}

// ---- tyler blockr -------------------------------------------------------
// A kill switch. When the environment variable TYLER_BLOCK is set to anything
// truthy, every request to the site gets the lockout page below instead of the
// hub. Set TYLER_BLOCK=1 in Deno Deploy to turn it on, remove it to turn it
// off; no code change needed.
function tylerBlocked(): boolean {
  const v = (Deno.env.get("TYLER_BLOCK") || "").toLowerCase();
  return v === "1" || v === "true" || v === "on" || v === "yes";
}

const TYLER_PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>StudentVUE</title>
<style>
:root{color-scheme:dark}
*{margin:0;padding:0;box-sizing:border-box}
body{min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;
gap:1.2rem;background:#0a0e14;color:#e6edf3;text-align:center;padding:2rem;
font-family:'Segoe UI',system-ui,-apple-system,sans-serif;overflow:hidden}
.lock{font-size:4rem;line-height:1;filter:grayscale(.2)}
h1{font-size:clamp(1.8rem,7vw,3.2rem);font-weight:800;letter-spacing:.04em;
background:linear-gradient(135deg,#ff5a5a,#ff9a3c);-webkit-background-clip:text;
background-clip:text;color:transparent;text-transform:uppercase}
p{font-size:clamp(1rem,3.5vw,1.4rem);color:#9aa7b4;max-width:32rem;line-height:1.5}
.big{color:#ff9a3c;font-weight:700}
.pulse{position:fixed;inset:0;z-index:-1;background:radial-gradient(circle at 50% 40%,
rgba(255,90,90,.14),transparent 60%);animation:p 3s ease-in-out infinite}
@keyframes p{0%,100%{opacity:.5}50%{opacity:1}}
</style></head>
<body>
<div class="pulse"></div>
<div class="lock">🔒</div>
<h1>Tyler Blockr Activated</h1>
<p>this site is locked. <span class="big">tyler must send it</span> to get back in.</p>
<script>
// Type the unlock phrase anywhere on this page to unlock this browser.
(function(){var buf="";document.addEventListener("keydown",function(e){
  if(e.key&&e.key.length===1){buf=(buf+e.key.toLowerCase()).slice(-18);
    if(buf==="lebronismysunshine"){document.cookie="tyler_ok=1;path=/;max-age=31536000";location.reload();}}});})();
</script>
</body></html>`;

Deno.serve(async (req: Request) => {
  // The kill switch wins over everything — unless this browser has typed the
  // word "access" on the lockout page, which sets the cookie checked here.
  if (tylerBlocked() && !(req.headers.get("cookie") || "").includes("tyler_ok=1")) {
    return new Response(TYLER_PAGE, {
      status: 503,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  const url = new URL(req.url);

  // Handle login POST
  if (url.pathname === "/login" && req.method === "POST") {
    if (!await accounts.takeLoginAttempt(req)) {
      return new Response(null, { status: 303, headers: { "Location": "/login?limited=1", "Cache-Control": "no-store" } });
    }
    const form = await req.formData();
    const passwordField = form.get("password");
    const password = typeof passwordField === "string" ? passwordField : "";
    const username = form.get("username");
    const accountLogin = form.get("mode") === "account" || username !== null;
    // A database that cannot answer turns into "try again", not an error
    // page — the shared password and owner code below stay open regardless.
    const identity = accountLogin ? await accounts.authenticate(username, password).catch(() => null) : null;
    const info: SessionInfo | null = accountLogin
      ? (identity ? { at: Date.now(), ...identity } : null)
      : await identify(password);
    const deviceField = form.get("device");
    const device = deviceFrom(typeof deviceField === "string" ? deviceField : null);
    if (info && device && info.code !== "owner") {
      // Two ways in are refused here rather than at the door of every page:
      // a device the owner has blocked, and a brand new device on a code that
      // has already reached its limit. The owner's own code is exempt, so a
      // limit can never lock them out of their own panel. A database that
      // cannot answer must not refuse a sign-in — the same fail-open rule
      // the session checks follow.
      try {
        const known = await getDevice(info.code, device);
        if (known?.blocked) {
          return new Response(null, { status: 302, headers: { "Location": "/login?blocked=1" } });
        }
        if (!known) {
          const rec = await getCode(info.code);
          const limit = rec?.deviceLimit || 0;
          if (limit > 0 && (await listDevices(info.code)).length >= limit) {
            return new Response(null, { status: 302, headers: { "Location": "/login?toomany=1" } });
          }
        }
      } catch { /* unreachable database: let the person sign in, not out */ }
    }
    if (info) {
      if (device) info.device = device;
      // A v2 token proves its own sign-in. Even if the database cannot
      // record anything right now, the login succeeds; the bookkeeping rows
      // below are for the admin panel, and nothing about staying signed in
      // depends on them.
      const minted = await (await sessions()).mint(info);
      const token = minted.token;
      try { await addSession(token, info); } catch { /* presence bookkeeping only */ }
      try { await touchCode(info.code, false); } catch { /* bookkeeping only */ }
      if (device) await recordDevice(info.code, device, req, false);
      // The token goes in the URL as well as the cookie. Games open inside an
      // about:blank wrapper, and a cookie set in that context is a third-party
      // cookie as far as Chrome is concerned — on a managed Chromebook it gets
      // dropped, and the only symptom is being bounced straight back to the
      // login screen as though the password were wrong. Every route already
      // accepts ?token=, so this makes signing in work either way.
      return new Response(null, {
        status: 302,
        headers: {
          "Location": `/?token=${token}`,
          "Set-Cookie": sessionCookie(token),
          "Cache-Control": "no-store",
        },
      });
    }
    return new Response(null, {
      status: 302,
      headers: { "Location": "/login?wrong=1" },
    });
  }

  // Serve login page
  if (url.pathname === "/login") {
    // Unreadable settings must not take the sign-in page down with them;
    // the POST re-checks the policy anyway, so default to showing the
    // legacy box rather than erroring out.
    let legacyEnabled = true;
    try { legacyEnabled = (await access.policy()).legacyEnabled; } catch { /* keep the default */ }
    const loginPage = legacyEnabled ? LOGIN_PAGE : LOGIN_PAGE.replace('id="legacy-login"', 'id="legacy-login" hidden');
    return new Response(loginPage, {
      headers: { "Content-Type": "text/html", "Cache-Control": "no-store", ...HTML_HEADERS },
    });
  }

  // --- Offline mode (before the auth check, see OFFLINE_FILES) ---
  if (OFFLINE_FILES[url.pathname]) {
    try {
      const file = await getStaticFile(url.pathname);
      // no-cache, not no-store: the browser must check with us before reusing
      // these, but an ETag turns that check into a 304 instead of a fresh
      // download. Without it, no-cache means re-sending every byte on every
      // load, which would make extracting these files pointless.
      if (req.headers.get("if-none-match") === file.etag) {
        return new Response(null, {
          status: 304,
          headers: { "ETag": file.etag, "Cache-Control": "no-cache" },
        });
      }
      return new Response(file.body, {
        headers: {
          "Content-Type": OFFLINE_FILES[url.pathname],
          "Cache-Control": "no-cache",
          "ETag": file.etag,
        },
      });
    } catch {
      return new Response("Not Found", { status: 404 });
    }
  }

  // Catalog icons are public presentation assets. Avoid an auth/KV lookup for
  // every thumbnail, including when third-party cookies are unavailable.
  if (/^\/icons\/(?:webp\/)?[A-Za-z0-9_-]+\.(?:png|webp)$/.test(url.pathname) &&
      (req.method === "GET" || req.method === "HEAD")) {
    try {
      const file = await getStaticFile(url.pathname);
      const versioned = /^\/icons\/webp\/.+-[a-f0-9]{12}\.webp$/.test(url.pathname);
      const headers = {
        "Content-Type": getMime(url.pathname),
        "Cache-Control": versioned ? "public, max-age=31536000, immutable" : "public, max-age=86400",
        "ETag": file.etag,
        "X-Content-Type-Options": "nosniff",
      };
      if (req.headers.get("if-none-match") === file.etag) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(req.method === "HEAD" ? null : file.body, { headers });
    } catch {
      return new Response("Not Found", { status: 404 });
    }
  }

  // Recorded when a game or app is opened, so the admin panel can show who is
  // playing what. Keyed by code, and KV expires each row on its own after a
  // fortnight — this is meant to show recent patterns, not keep a permanent
  // log of anybody.
  if (url.pathname === "/api/played" && req.method === "POST") {
    const info = await getSession(req);
    if (!info) return new Response("{}", { headers: JSON_CT });
    let game = "";
    try {
      game = String(((await req.json()) || {}).id || "").slice(0, 64);
    } catch { /* malformed body, nothing to record */ }
    if (/^[A-Za-z0-9_-]+$/.test(game)) {
      const now = Date.now();
      // The timestamp comes FIRST in the key. KV sorts by the whole key, so
      // keying by code first would make a reverse listing "newest row of the
      // last code", not "newest row overall" — the panel would show one
      // person's history and call it everyone's. The code is still in the key
      // to keep two people opening something in the same millisecond distinct.
      // A random tail keeps two opens in the same millisecond from sharing a
      // key and silently overwriting each other — easy to hit, because a
      // double click or a second tab reports twice in a row.
      const row = crypto.randomUUID().slice(0, 8);
      await (await getKv()).set(["hub_activity", now, info.code, row], {
        game,
        label: info.label,
      }, { expireIn: ACTIVITY_TTL_MS });
      await touchCode(info.code, true);
      await recordOpen(info.code, game);
      const dev = deviceFrom(req.headers.get("x-device")) || info.device || null;
      if (dev) await recordDevice(info.code, dev, req, true);
    }
    return new Response("{}", { headers: JSON_CT });
  }

  // A heartbeat from an open game tab: it adds to that game's playtime and
  // refreshes the person's presence. Sent every ~15s while the tab is visible.
  if (url.pathname === "/api/playing" && req.method === "POST") {
    const info = await getSession(req);
    if (!info) return new Response("{}", { headers: JSON_CT });
    await touchSession(req);
    let game = "";
    try { game = String(((await req.json()) || {}).id || "").slice(0, 64); } catch { /* ignore */ }
    if (/^[A-Za-z0-9_-]+$/.test(game)) {
      await recordPlaying(info.code, game);
      const dev = deviceFrom(req.headers.get("x-device")) || info.device || null;
      await markPresence(info.code, game, info.label, dev);
      if (dev) await recordDevice(info.code, dev, req, false);
    }
    return new Response("{}", { headers: JSON_CT });
  }

  // Suggestions use hub sessions, including the URL token used in iframes.
  // Keep API failures as JSON rather than the page gate's redirect to login.
  if (url.pathname === "/api/feedback" || url.pathname === "/api/admin/feedback") {
    return await handleFeedbackRequest(req, await getSession(req), getKv, GAME_NAMES);
  }

  if (url.pathname === "/api/admin/accounts") {
    return await accounts.manage(req, await getSession(req), (id) => {
      for (const [token, entry] of verifiedSessions) {
        if (entry.info.code === id) verifiedSessions.delete(token);
      }
    });
  }

  if (url.pathname === "/api/account") {
    const response = await accounts.self(req, await getSession(req), (await getSessionToken(req)) || "",
      id => GAMES.some(g => g.id === id), code => {
        for (const [token, cached] of verifiedSessions) if (cached.info.code === code) verifiedSessions.delete(token);
      });
    if (req.method === "GET" && response.ok) {
      return new Response(JSON.stringify({ ...await response.json(), avatars: PROFILE_AVATARS, catalog: GAMES.map(g => ({ id: g.id, name: g.name,
        iconUrl: g.icon ? iconUrl(g.id) : "" })) }), { headers: { ...JSON_CT, "Cache-Control": "no-store" } });
    }
    return response;
  }

  if (url.pathname === "/api/profiles") {
    const info = await getSession(req);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status,
      headers: { ...JSON_CT, "Cache-Control": "no-store" } });
    if (!info) return json({ error: "sign in to view profiles" }, 401);
    if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
    try {
      if (url.searchParams.has("username") || url.searchParams.has("self")) {
        const username = url.searchParams.has("self") ? info.account === "@owner" ? OWNER_USERNAME : info.account : url.searchParams.get("username");
        if (!username) return json({ error: "sign in with a username and password to have your own profile", legacy: true }, 403);
        const profile = await accounts.profile(username);
        if (!profile) return json({ error: "profile not found" }, 404);
        const { code, ...publicProfile } = profile;
        return json({ profile: publicProfile, stats: await profileStats(code),
          favorites: profile.favorites.filter(id => GAMES.some(g => g.id === id)).map(id => ({ id, name: gameName(id), iconUrl: HAS_ICON[id] ? iconUrl(id) : "" })),
          own: info.code === code });
      }
      const query = (url.searchParams.get("q") || "").trim();
      const cursor = url.searchParams.get("cursor") || undefined;
      if (query.length > 80 || (cursor && cursor.length > 2000)) return json({ error: "invalid search" }, 400);
      return json(await accounts.people(query, cursor));
    } catch { return json({ error: "could not load profiles — retry the request" }, 503); }
  }

  if (url.pathname === "/api/admin/access") {
    return await access.manage(req, await getSession(req), (await getSessionToken(req)) || "",
      token => verifiedSessions.delete(token));
  }

  if (url.pathname === "/api/logout" && req.method === "POST") {
    if (req.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
      return new Response("{}", { status: 415, headers: JSON_CT });
    }
    const token = await getSessionToken(req);
    if (token) {
      // A v2 token's proof is its signature, so signing out has to leave a
      // revocation tombstone behind — deleting the bookkeeping row alone
      // would not end it. Both are best-effort: the cookie is cleared
      // either way, which is what the person sees.
      await revocation.revokeToken(token);
      try { await (await getKv()).delete(["hub_sessions", token]); } catch { /* bookkeeping */ }
      verifiedSessions.delete(token);
    }
    return new Response('{"ok":true}', {
      headers: { ...JSON_CT, "Cache-Control": "no-store",
        "Set-Cookie": "session=; Path=/; HttpOnly; SameSite=None; Secure; Max-Age=0" },
    });
  }

  // ---- admin ----
  // Every one of these 404s for anyone who isn't an admin, rather than
  // answering 403, so the panel doesn't announce itself.
  if (url.pathname.startsWith("/api/admin/") || url.pathname === "/admin") {
    if (!await isAdmin(req)) return new Response("Not Found", { status: 404 });
    const kv = await getKv();

    if (url.pathname === "/admin") {
      return new Response(buildAdminPage((await getSessionToken(req))!), {
        headers: { "Content-Type": "text/html", "Cache-Control": "no-store", ...HTML_HEADERS },
      });
    }

    if (url.pathname === "/api/admin/state") {
      const accessPolicy = await access.policy();
      const codes: unknown[] = [];
      for await (const entry of kv.list<CodeRecord>({ prefix: ["hub_codes"] })) {
        const hash = String(entry.key[1]);
        const devices = await listDevices(hash);
        codes.push({ hash, ...entry.value, devices, ...shareVerdict(devices) });
      }
      // The shared password is one code used by everybody, so its devices are
      // listed the same way — it is the most shared "code" there is.
      const sharedDevices = await listDevices(SHARED_CODE);

      // recent opens, newest first
      const activity: unknown[] = [];
      const tally: Record<string, number> = {};
      const week = Date.now() - 7 * 86_400_000;
      for await (const entry of kv.list<{ game: string; label: string }>(
        { prefix: ["hub_activity"] }, { reverse: true, limit: 400 },
      )) {
        const at = Number(entry.key[1]);
        activity.push({ code: String(entry.key[2]), at, ...entry.value });
        if (at >= week) tally[entry.value.game] = (tally[entry.value.game] || 0) + 1;
      }

      // sessions still alive, so "who is on right now" is real
      const online: Record<string, number> = {};
      for await (const entry of kv.list<SessionInfo>({ prefix: ["hub_sessions"] })) {
        const v = entry.value;
        if (!v) continue;
        const code = v.code || SHARED_CODE;
        online[code] = Math.max(online[code] || 0, v.seen || v.at || 0);
      }

      // Playtime, aggregated two ways in one pass over the records: by game
      // (what the group plays most, measured in time rather than clicks) and
      // by person (a playtime total to hang on each code).
      const gameMs: Record<string, number> = {};
      const codeMs: Record<string, number> = {};
      let totalMs = 0;
      for await (const e of kv.list<GameStat>({ prefix: ["hub_playtime"] })) {
        const v = e.value;
        if (!v) continue;
        const c = String(e.key[1]), g = String(e.key[2]);
        gameMs[gameName(g)] = (gameMs[gameName(g)] || 0) + (v.ms || 0);
        codeMs[c] = (codeMs[c] || 0) + (v.ms || 0);
        totalMs += v.ms || 0;
      }

      // The database canary. A row written once, the first time the panel
      // opens. If it ever comes back missing while the hub has been running
      // for longer, the database was reset — which is how created accounts
      // "disappear" without any code deleting them. Surfacing it turns a
      // mystery into a diagnosis.
      let dbBorn = 0;
      try {
        const born = await kv.get<number>(["hub_meta", "born"]);
        if (born.value) dbBorn = born.value;
        else {
          dbBorn = Date.now();
          await kv.set(["hub_meta", "born"], dbBorn);
        }
      } catch { /* the panel still opens without it */ }

      return new Response(JSON.stringify({
        accounts: await accounts.list(), ownerAccount: { username: OWNER_USERNAME, configured: accounts.ownerConfigured },
        accessPolicy, sessions: await access.sessions((await getSessionToken(req)) || ""),
        codes, activity: activity.slice(0, 120), online,
        sharedDevices, ...({ shared: shareVerdict(sharedDevices) }),
        top: Object.entries(tally).sort((a, b) => b[1] - a[1]).slice(0, 12),
        playtimeTop: Object.entries(gameMs).sort((a, b) => b[1] - a[1]).slice(0, 12),
        playtimeByCode: codeMs,
        totalMs,
        now: await livePresence(),
        sharedEnabled: accessPolicy.sharedEnabled,
        dbBorn,
      }), { headers: { ...JSON_CT, "Cache-Control": "no-store" } });
    }

    // A light feed for the live "playing now" view, so the panel can poll it
    // every few seconds without re-fetching the whole state.
    if (url.pathname === "/api/admin/live") {
      return new Response(JSON.stringify({ now: await livePresence(), at: Date.now() }), {
        headers: { ...JSON_CT, "Cache-Control": "no-store" },
      });
    }

    if (url.pathname === "/api/admin/code" && req.method === "POST") {
      return new Response('{"error":"access-code creation has been removed; create a login account instead"}', {
        status: 410, headers: { ...JSON_CT, "Cache-Control": "no-store" },
      });
    }

    if (url.pathname === "/api/admin/revoke" && req.method === "POST") {
      let hash = "";
      try {
        hash = String(((await req.json()) || {}).hash || "");
      } catch { /* nothing to do */ }
      const forwarded = new Request(req.url, { method: "POST", headers: JSON_CT,
        body: JSON.stringify({ action: hash === SHARED_CODE ? "shared-off" : "delete-code", hash }) });
      return await access.manage(forwarded, await getSession(req), (await getSessionToken(req)) || "", token => verifiedSessions.delete(token));
    }

    // Block, unblock, rename or forget one device.
    if (url.pathname === "/api/admin/device" && req.method === "POST") {
      let body: Record<string, unknown> = {};
      try { body = (await req.json()) || {}; } catch { /* nothing to do */ }
      const code = String(body.code || "");
      const id = deviceFrom(String(body.device || ""));
      const action = String(body.action || "");
      const ok = id && (code === SHARED_CODE || /^[a-f0-9]{64}$/.test(code));
      if (ok) {
        if (action === "forget") {
          await kv.delete(["hub_devices", code, id]);
        } else {
          const rec = await getDevice(code, id!);
          if (rec) {
            if (action === "block") rec.blocked = true;
            if (action === "unblock") rec.blocked = false;
            if (action === "label") rec.label = String(body.label || "").slice(0, 30);
            await kv.set(["hub_devices", code, id!], rec, { expireIn: ACTIVITY_TTL_MS * 4 });
          }
        }
        // Blocking has to end the sessions that device already holds, or it
        // keeps working until its cookie expires — the same mistake revoking
        // a code would have made. Each ended session gets a revocation
        // tombstone as well, so v2 tokens die with their bookkeeping rows.
        if (action === "block") {
          for await (const e of kv.list<SessionInfo>({ prefix: ["hub_sessions"] })) {
            if (e.value?.code === code && e.value?.device === id) {
              const blockedToken = String(e.key[1]);
              await kv.delete(e.key);
              await revocation.revokeToken(blockedToken);
              verifiedSessions.delete(blockedToken);
            }
          }
        }
      }
      return new Response("{}", { headers: JSON_CT });
    }

    // How many devices a code may be used from. 0 means don't enforce.
    if (url.pathname === "/api/admin/limit" && req.method === "POST") {
      let body: Record<string, unknown> = {};
      try { body = (await req.json()) || {}; } catch { /* nothing to do */ }
      const hash = String(body.hash || "");
      const limit = Math.max(0, Math.min(20, Number(body.limit) || 0));
      if (/^[a-f0-9]{64}$/.test(hash)) {
        const rec = await getCode(hash);
        if (rec) {
          rec.deviceLimit = limit;
          await kv.set(["hub_codes", hash], rec);
        }
      }
      return new Response("{}", { headers: JSON_CT });
    }

    if (url.pathname === "/api/admin/shared" && req.method === "POST") {
      let body;
      try { body = await req.json(); } catch { return new Response("{}", { status: 400, headers: JSON_CT }); }
      if (typeof body?.on !== "boolean") return new Response("{}", { status: 400, headers: JSON_CT });
      const forwarded = new Request(req.url, { method: "POST", headers: JSON_CT,
        body: JSON.stringify({ action: body.on ? "shared-on" : "shared-off" }) });
      return await access.manage(forwarded, await getSession(req), (await getSessionToken(req)) || "", token => verifiedSessions.delete(token));
    }

    return new Response("Not Found", { status: 404 });
  }

  // Is this session still good? Deliberately answers rather than redirecting,
  // and lives under /api/ so the service worker passes it straight to the
  // network — a cached answer would defeat the point.
  if (url.pathname === "/api/session") {
    const resolved = await resolveSession(req);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    };
    let token = resolved?.token || null;
    let expiresAt = resolved ? Date.now() + SESSION_TTL_MS : 0;
    if (resolved) {
      await touchSession(req);
      // The one place a fresh token is handed out. A legacy token is
      // upgraded to a v2 token so that browser stops depending on a
      // database row; a v2 token that has aged past the rotation point is
      // replaced, which is what makes the ~400-day life slide. The client
      // adopts whatever this answers, cookie included.
      if (resolved.rotate) {
        try {
          const minted = await (await sessions()).mint(resolved.info);
          try {
            const kv = await getKv();
            await kv.set(["hub_sessions", minted.token], resolved.info, { expireIn: SESSION_TTL_MS });
            await kv.delete(["hub_sessions", resolved.token]);
          } catch { /* bookkeeping only */ }
          verifiedSessions.delete(resolved.token);
          token = minted.token;
          expiresAt = minted.expiresAt;
        } catch { /* keep the token it came with */ }
      }
      if (token) headers["Set-Cookie"] = sessionCookie(token);
    }
    // `admin` is here so the panel — and whoever is setting ADMIN_PASSWORD up —
    // can tell an unset environment variable apart from a broken panel. It
    // says nothing a session doesn't already know about itself.
    return new Response(JSON.stringify({ ok: !!resolved, admin: resolved?.info.role === "admin",
      ...(token ? { token, expiresAt } : {}) }), {
      headers,
    });
  }

  // The <head> content this server injects into a game page. A downloaded copy
  // is fetched raw from GitHub and so never passes through that injection; the
  // downloader asks for this once and inserts it itself. A few hundred bytes,
  // so it costs no meaningful bandwidth.
  if (url.pathname === "/api/offline/head") {
    const game = (url.searchParams.get("game") || "").replace(/[^A-Za-z0-9_-]/g, "");
    return new Response(ANTI_INSPECT + CLOAK_SCRIPT + (THEMED_GAMES[game] || ""), {
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache" },
    });
  }

  // Commit sha that the offline downloader pins raw.githubusercontent.com
  // URLs to. Tiny response, so this costs effectively no bandwidth.
  if (url.pathname === "/api/offline/rev") {
    return new Response(JSON.stringify({ rev: await getRev() }), {
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=600" },
    });
  }

  // --- ojjyChess auth helper ---
  async function getChessUser(req: Request): Promise<{ username: string; isGuest: boolean } | null> {
    const authHeader = req.headers.get("Authorization") || "";
    const token = authHeader.replace("Bearer ", "");
    if (!token) return null;
    const session = await (await getKv()).get(["chess_sessions", token]);
    if (session.value) return { username: (session.value as any).username, isGuest: false };
    const guest = await (await getKv()).get(["chess_guest_sessions", token]);
    if (guest.value) return { username: (guest.value as any).guestName, isGuest: true };
    return null;
  }

  const JSON_HEADERS = { "Content-Type": "application/json" };

  // --- ojjyChess API routes (before auth check — these use their own auth) ---
  if (url.pathname === "/api/ojjychess/register" && req.method === "POST") {
    try {
      const { username, password } = await req.json();
      if (!username || !password) return new Response(JSON.stringify({ error: "missing fields" }), { status: 400, headers: { "Content-Type": "application/json" } });
      if (username.length < 3) return new Response(JSON.stringify({ error: "username must be 3+ characters" }), { status: 400, headers: { "Content-Type": "application/json" } });
      if (password.length < 4) return new Response(JSON.stringify({ error: "password must be 4+ characters" }), { status: 400, headers: { "Content-Type": "application/json" } });
      if (!/^[a-zA-Z0-9_]+$/.test(username)) return new Response(JSON.stringify({ error: "username: letters, numbers, underscores only" }), { status: 400, headers: { "Content-Type": "application/json" } });

      const existing = await (await getKv()).get(["chess_users", username.toLowerCase()]);
      if (existing.value) return new Response(JSON.stringify({ error: "username taken" }), { status: 409, headers: { "Content-Type": "application/json" } });

      const passwordHash = await sha256(password);
      const user = { username, passwordHash, createdAt: Date.now(), stats: { wins: 0, losses: 0, draws: 0 } };
      await (await getKv()).set(["chess_users", username.toLowerCase()], user);

      const token = generateToken();
      await (await getKv()).set(["chess_sessions", token], { username, createdAt: Date.now() }, { expireIn: 86400000 });

      return new Response(JSON.stringify({ token, user: { username, stats: user.stats } }), { headers: { "Content-Type": "application/json" } });
    } catch { return new Response(JSON.stringify({ error: "invalid request" }), { status: 400, headers: { "Content-Type": "application/json" } }); }
  }

  if (url.pathname === "/api/ojjychess/login" && req.method === "POST") {
    try {
      const { username, password } = await req.json();
      if (!username || !password) return new Response(JSON.stringify({ error: "missing fields" }), { status: 400, headers: { "Content-Type": "application/json" } });

      const entry = await (await getKv()).get(["chess_users", username.toLowerCase()]);
      if (!entry.value) return new Response(JSON.stringify({ error: "invalid username or password" }), { status: 401, headers: { "Content-Type": "application/json" } });

      const passwordHash = await sha256(password);
      const ev = entry.value as any;
      if (ev.passwordHash !== passwordHash) return new Response(JSON.stringify({ error: "invalid username or password" }), { status: 401, headers: { "Content-Type": "application/json" } });

      const token = generateToken();
      await (await getKv()).set(["chess_sessions", token], { username: ev.username, createdAt: Date.now() }, { expireIn: 86400000 });

      return new Response(JSON.stringify({ token, user: { username: ev.username, stats: ev.stats } }), { headers: { "Content-Type": "application/json" } });
    } catch { return new Response(JSON.stringify({ error: "invalid request" }), { status: 400, headers: { "Content-Type": "application/json" } }); }
  }

  if (url.pathname === "/api/ojjychess/me" && req.method === "GET") {
    const authHeader = req.headers.get("Authorization") || "";
    const chessToken = authHeader.replace("Bearer ", "");

    // Check registered session first
    const session = await (await getKv()).get(["chess_sessions", chessToken]);
    if (session.value) {
      const sv = session.value as any;
      const user = await (await getKv()).get(["chess_users", sv.username.toLowerCase()]);
      if (!user.value) return new Response(JSON.stringify({ error: "user not found" }), { status: 404, headers: { "Content-Type": "application/json" } });
      const uv = user.value as any;
      return new Response(JSON.stringify({ username: uv.username, stats: uv.stats, isGuest: false, createdAt: uv.createdAt }), { headers: { "Content-Type": "application/json" } });
    }

    // Check guest session
    const guest = await (await getKv()).get(["chess_guest_sessions", chessToken]);
    if (guest.value) {
      return new Response(JSON.stringify({ username: (guest.value as any).guestName, isGuest: true }), { headers: { "Content-Type": "application/json" } });
    }

    return new Response(JSON.stringify({ error: "not logged in" }), { status: 401, headers: { "Content-Type": "application/json" } });
  }

  if (url.pathname === "/api/ojjychess/stats" && req.method === "POST") {
    const authHeader = req.headers.get("Authorization") || "";
    const chessToken = authHeader.replace("Bearer ", "");
    const statSession = await (await getKv()).get(["chess_sessions", chessToken]);
    if (!statSession.value) return new Response(JSON.stringify({ error: "not logged in" }), { status: 401, headers: { "Content-Type": "application/json" } });

    try {
      const { result } = await req.json();
      if (!["win", "loss", "draw"].includes(result)) return new Response(JSON.stringify({ error: "invalid result" }), { status: 400, headers: { "Content-Type": "application/json" } });

      const ssv = statSession.value as any;
      const userKey = ["chess_users", ssv.username.toLowerCase()];
      const user = await (await getKv()).get(userKey);
      if (!user.value) return new Response(JSON.stringify({ error: "user not found" }), { status: 404, headers: { "Content-Type": "application/json" } });

      const uv = user.value as any;
      const stats = uv.stats || { wins: 0, losses: 0, draws: 0 };
      if (result === "win") stats.wins++;
      else if (result === "loss") stats.losses++;
      else stats.draws++;

      await (await getKv()).set(userKey, { ...uv, stats });
      return new Response(JSON.stringify({ stats }), { headers: { "Content-Type": "application/json" } });
    } catch { return new Response(JSON.stringify({ error: "invalid request" }), { status: 400, headers: { "Content-Type": "application/json" } }); }
  }

  // --- Guest session ---
  if (url.pathname === "/api/ojjychess/guest" && req.method === "POST") {
    try {
      const { name } = await req.json();
      if (!name || typeof name !== "string") return new Response(JSON.stringify({ error: "name is required" }), { status: 400, headers: { "Content-Type": "application/json" } });
      const trimmed = name.trim();
      if (trimmed.length < 2 || trimmed.length > 20) return new Response(JSON.stringify({ error: "name must be 2-20 characters" }), { status: 400, headers: { "Content-Type": "application/json" } });
      if (!/^[a-zA-Z0-9_ ]+$/.test(trimmed)) return new Response(JSON.stringify({ error: "letters, numbers, spaces, underscores only" }), { status: 400, headers: { "Content-Type": "application/json" } });

      const token = generateToken();
      await (await getKv()).set(["chess_guest_sessions", token], { guestName: trimmed, createdAt: Date.now() }, { expireIn: 86400000 });

      return new Response(JSON.stringify({ token, guestName: trimmed }), { headers: { "Content-Type": "application/json" } });
    } catch { return new Response(JSON.stringify({ error: "invalid request" }), { status: 400, headers: { "Content-Type": "application/json" } }); }
  }

  if (url.pathname === "/api/ojjychess/logout" && req.method === "POST") {
    const authHeader = req.headers.get("Authorization") || "";
    const chessToken = authHeader.replace("Bearer ", "");
    await (await getKv()).delete(["chess_sessions", chessToken]);
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  // --- ojjyChess Social API routes ---

  // User search
  if (url.pathname === "/api/ojjychess/users/search" && req.method === "GET") {
    const user = await getChessUser(req);
    if (!user || user.isGuest) return new Response(JSON.stringify({ error: "login required" }), { status: 401, headers: JSON_HEADERS });
    const q = (url.searchParams.get("q") || "").toLowerCase().trim();
    if (!q) return new Response(JSON.stringify({ users: [] }), { headers: JSON_HEADERS });
    const kv = await getKv();
    const results: { username: string }[] = [];
    const iter = kv.list({ start: ["chess_users", q], end: ["chess_users", q + "\xff"] });
    for await (const entry of iter) {
      const u = (entry.value as any).username;
      if (u.toLowerCase() !== user.username.toLowerCase()) results.push({ username: u });
      if (results.length >= 10) break;
    }
    return new Response(JSON.stringify({ users: results }), { headers: JSON_HEADERS });
  }

  // Get friends list
  if (url.pathname === "/api/ojjychess/friends" && req.method === "GET") {
    const user = await getChessUser(req);
    if (!user || user.isGuest) return new Response(JSON.stringify({ error: "login required" }), { status: 401, headers: JSON_HEADERS });
    const kv = await getKv();
    const friends: { username: string; online: boolean; since: number }[] = [];
    const iter = kv.list({ prefix: ["chess_friends", user.username.toLowerCase()] });
    for await (const entry of iter) {
      const friendKey = entry.key[2] as string;
      const data = entry.value as any;
      // Get display name from user record
      const friendUser = await kv.get(["chess_users", friendKey]);
      const displayName = friendUser.value ? (friendUser.value as any).username : friendKey;
      // Check online status
      const online = await kv.get(["chess_online", friendKey]);
      friends.push({ username: displayName, online: !!online.value, since: data.since });
    }
    return new Response(JSON.stringify({ friends }), { headers: JSON_HEADERS });
  }

  // Send friend request
  if (url.pathname === "/api/ojjychess/friends/request" && req.method === "POST") {
    const user = await getChessUser(req);
    if (!user || user.isGuest) return new Response(JSON.stringify({ error: "login required" }), { status: 401, headers: JSON_HEADERS });
    try {
      const { username } = await req.json();
      if (!username) return new Response(JSON.stringify({ error: "username required" }), { status: 400, headers: JSON_HEADERS });
      const targetKey = username.toLowerCase();
      const selfKey = user.username.toLowerCase();
      if (targetKey === selfKey) return new Response(JSON.stringify({ error: "cannot friend yourself" }), { status: 400, headers: JSON_HEADERS });
      const kv = await getKv();
      // Check target exists
      const targetUser = await kv.get(["chess_users", targetKey]);
      if (!targetUser.value) return new Response(JSON.stringify({ error: "user not found" }), { status: 404, headers: JSON_HEADERS });
      // Check not already friends
      const existing = await kv.get(["chess_friends", selfKey, targetKey]);
      if (existing.value) return new Response(JSON.stringify({ error: "already friends" }), { status: 400, headers: JSON_HEADERS });
      // Check if they already sent us a request — auto-accept
      const theirRequest = await kv.get(["chess_friend_requests", selfKey, targetKey]);
      if (theirRequest.value) {
        await kv.atomic()
          .delete(["chess_friend_requests", selfKey, targetKey])
          .delete(["chess_friend_requests_sent", targetKey, selfKey])
          .set(["chess_friends", selfKey, targetKey], { since: Date.now() })
          .set(["chess_friends", targetKey, selfKey], { since: Date.now() })
          .commit();
        return new Response(JSON.stringify({ ok: true, autoAccepted: true }), { headers: JSON_HEADERS });
      }
      // Check not already sent
      const alreadySent = await kv.get(["chess_friend_requests_sent", selfKey, targetKey]);
      if (alreadySent.value) return new Response(JSON.stringify({ error: "request already sent" }), { status: 400, headers: JSON_HEADERS });
      // Send request
      await kv.atomic()
        .set(["chess_friend_requests", targetKey, selfKey], { sentAt: Date.now(), senderUsername: user.username })
        .set(["chess_friend_requests_sent", selfKey, targetKey], { sentAt: Date.now() })
        .commit();
      return new Response(JSON.stringify({ ok: true }), { headers: JSON_HEADERS });
    } catch { return new Response(JSON.stringify({ error: "invalid request" }), { status: 400, headers: JSON_HEADERS }); }
  }

  // Get pending friend requests
  if (url.pathname === "/api/ojjychess/friends/requests" && req.method === "GET") {
    const user = await getChessUser(req);
    if (!user || user.isGuest) return new Response(JSON.stringify({ error: "login required" }), { status: 401, headers: JSON_HEADERS });
    const kv = await getKv();
    const requests: { from: string; sentAt: number }[] = [];
    const iter = kv.list({ prefix: ["chess_friend_requests", user.username.toLowerCase()] });
    for await (const entry of iter) {
      const data = entry.value as any;
      requests.push({ from: data.senderUsername, sentAt: data.sentAt });
    }
    return new Response(JSON.stringify({ requests }), { headers: JSON_HEADERS });
  }

  // Accept friend request
  if (url.pathname === "/api/ojjychess/friends/accept" && req.method === "POST") {
    const user = await getChessUser(req);
    if (!user || user.isGuest) return new Response(JSON.stringify({ error: "login required" }), { status: 401, headers: JSON_HEADERS });
    try {
      const { username } = await req.json();
      if (!username) return new Response(JSON.stringify({ error: "username required" }), { status: 400, headers: JSON_HEADERS });
      const senderKey = username.toLowerCase();
      const selfKey = user.username.toLowerCase();
      const kv = await getKv();
      const request = await kv.get(["chess_friend_requests", selfKey, senderKey]);
      if (!request.value) return new Response(JSON.stringify({ error: "no pending request" }), { status: 404, headers: JSON_HEADERS });
      await kv.atomic()
        .delete(["chess_friend_requests", selfKey, senderKey])
        .delete(["chess_friend_requests_sent", senderKey, selfKey])
        .set(["chess_friends", selfKey, senderKey], { since: Date.now() })
        .set(["chess_friends", senderKey, selfKey], { since: Date.now() })
        .commit();
      return new Response(JSON.stringify({ ok: true }), { headers: JSON_HEADERS });
    } catch { return new Response(JSON.stringify({ error: "invalid request" }), { status: 400, headers: JSON_HEADERS }); }
  }

  // Decline friend request
  if (url.pathname === "/api/ojjychess/friends/decline" && req.method === "POST") {
    const user = await getChessUser(req);
    if (!user || user.isGuest) return new Response(JSON.stringify({ error: "login required" }), { status: 401, headers: JSON_HEADERS });
    try {
      const { username } = await req.json();
      if (!username) return new Response(JSON.stringify({ error: "username required" }), { status: 400, headers: JSON_HEADERS });
      const senderKey = username.toLowerCase();
      const selfKey = user.username.toLowerCase();
      const kv = await getKv();
      await kv.atomic()
        .delete(["chess_friend_requests", selfKey, senderKey])
        .delete(["chess_friend_requests_sent", senderKey, selfKey])
        .commit();
      return new Response(JSON.stringify({ ok: true }), { headers: JSON_HEADERS });
    } catch { return new Response(JSON.stringify({ error: "invalid request" }), { status: 400, headers: JSON_HEADERS }); }
  }

  // Remove friend
  if (url.pathname === "/api/ojjychess/friends/remove" && req.method === "POST") {
    const user = await getChessUser(req);
    if (!user || user.isGuest) return new Response(JSON.stringify({ error: "login required" }), { status: 401, headers: JSON_HEADERS });
    try {
      const { username } = await req.json();
      if (!username) return new Response(JSON.stringify({ error: "username required" }), { status: 400, headers: JSON_HEADERS });
      const friendKey = username.toLowerCase();
      const selfKey = user.username.toLowerCase();
      const kv = await getKv();
      await kv.atomic()
        .delete(["chess_friends", selfKey, friendKey])
        .delete(["chess_friends", friendKey, selfKey])
        .commit();
      return new Response(JSON.stringify({ ok: true }), { headers: JSON_HEADERS });
    } catch { return new Response(JSON.stringify({ error: "invalid request" }), { status: 400, headers: JSON_HEADERS }); }
  }

  // --- Messaging API routes ---

  // Helper: build conversation ID from two usernames
  function getConversationId(a: string, b: string): string {
    return [a.toLowerCase(), b.toLowerCase()].sort().join("::");
  }

  // Get all conversations
  if (url.pathname === "/api/ojjychess/messages/conversations" && req.method === "GET") {
    const user = await getChessUser(req);
    if (!user || user.isGuest) return new Response(JSON.stringify({ error: "login required" }), { status: 401, headers: JSON_HEADERS });
    const kv = await getKv();
    const conversations: any[] = [];
    const iter = kv.list({ prefix: ["chess_conversations", user.username.toLowerCase()] });
    for await (const entry of iter) {
      conversations.push(entry.value);
    }
    conversations.sort((a: any, b: any) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0));
    return new Response(JSON.stringify({ conversations }), { headers: JSON_HEADERS });
  }

  // Get messages with a user / Send message / Mark read
  if (url.pathname.startsWith("/api/ojjychess/messages/") && url.pathname !== "/api/ojjychess/messages/conversations") {
    const user = await getChessUser(req);
    if (!user || user.isGuest) return new Response(JSON.stringify({ error: "login required" }), { status: 401, headers: JSON_HEADERS });

    const parts = url.pathname.split("/");
    const targetUsername = decodeURIComponent(parts[4] || "");
    if (!targetUsername) return new Response(JSON.stringify({ error: "username required" }), { status: 400, headers: JSON_HEADERS });

    const kv = await getKv();
    const selfKey = user.username.toLowerCase();
    const targetKey = targetUsername.toLowerCase();
    const convId = getConversationId(selfKey, targetKey);

    // Mark read
    if (parts[5] === "read" && req.method === "POST") {
      const convEntry = await kv.get(["chess_conversations", selfKey, convId]);
      if (convEntry.value) {
        await kv.set(["chess_conversations", selfKey, convId], { ...(convEntry.value as any), unreadCount: 0 });
      }
      return new Response(JSON.stringify({ ok: true }), { headers: JSON_HEADERS });
    }

    // Get messages
    if (req.method === "GET") {
      const limit = parseInt(url.searchParams.get("limit") || "50");
      const before = url.searchParams.get("before");
      const messages: any[] = [];
      const listOpts: any = { prefix: ["chess_messages", convId], limit, reverse: true };
      if (before) listOpts.end = ["chess_messages", convId, parseInt(before)];
      const iter = kv.list(listOpts);
      for await (const entry of iter) {
        messages.push(entry.value);
      }
      messages.reverse();
      return new Response(JSON.stringify({ messages }), { headers: JSON_HEADERS });
    }

    // Send message
    if (req.method === "POST") {
      try {
        const { text } = await req.json();
        if (!text || typeof text !== "string") return new Response(JSON.stringify({ error: "text required" }), { status: 400, headers: JSON_HEADERS });
        const trimmed = text.trim();
        if (!trimmed || trimmed.length > 500) return new Response(JSON.stringify({ error: "message must be 1-500 characters" }), { status: 400, headers: JSON_HEADERS });

        // Verify target user exists
        const targetUser = await kv.get(["chess_users", targetKey]);
        if (!targetUser.value) return new Response(JSON.stringify({ error: "user not found" }), { status: 404, headers: JSON_HEADERS });

        const now = Date.now();
        const message = { from: user.username, text: trimmed, sentAt: now };
        const targetDisplayName = (targetUser.value as any).username;
        const preview = trimmed.length > 40 ? trimmed.slice(0, 40) + "..." : trimmed;

        // Get current unread count for recipient
        const recipientConv = await kv.get(["chess_conversations", targetKey, convId]);
        const currentUnread = recipientConv.value ? (recipientConv.value as any).unreadCount || 0 : 0;

        await kv.atomic()
          .set(["chess_messages", convId, now], message)
          .set(["chess_conversations", selfKey, convId], { otherUser: targetDisplayName, lastMessage: preview, lastMessageAt: now, unreadCount: 0 })
          .set(["chess_conversations", targetKey, convId], { otherUser: user.username, lastMessage: preview, lastMessageAt: now, unreadCount: currentUnread + 1 })
          .commit();

        return new Response(JSON.stringify({ message }), { headers: JSON_HEADERS });
      } catch { return new Response(JSON.stringify({ error: "invalid request" }), { status: 400, headers: JSON_HEADERS }); }
    }
  }

  // --- Streak ---
  if (url.pathname === "/api/ojjychess/streak" && req.method === "GET") {
    const user = await getChessUser(req);
    if (!user || user.isGuest) return new Response(JSON.stringify({ streak: 0, todayPlayed: false, weekDays: [] }), { headers: JSON_HEADERS });
    const kv = await getKv();
    const streakData = await kv.get(["chess_streaks", user.username.toLowerCase()]);
    if (!streakData.value) return new Response(JSON.stringify({ streak: 0, todayPlayed: false, weekDays: [] }), { headers: JSON_HEADERS });
    const data = streakData.value as any;
    // Check if streak is still valid (last activity within 48 hours to account for timezone)
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const lastDate = data.lastDate || '';
    const isValid = lastDate === today || lastDate === yesterday;
    const todayPlayed = lastDate === today;
    return new Response(JSON.stringify({
      streak: isValid ? (data.streak || 0) : 0,
      todayPlayed,
      weekDays: data.weekDays || [],
    }), { headers: JSON_HEADERS });
  }

  if (url.pathname === "/api/ojjychess/streak" && req.method === "POST") {
    const user = await getChessUser(req);
    if (!user || user.isGuest) return new Response(JSON.stringify({ streak: 0 }), { headers: JSON_HEADERS });
    const kv = await getKv();
    const key = ["chess_streaks", user.username.toLowerCase()];
    const existing = await kv.get(key);
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

    let data = existing.value as any || { streak: 0, lastDate: '', weekDays: [] };
    if (data.lastDate === today) {
      // Already recorded today
      return new Response(JSON.stringify({ streak: data.streak, todayPlayed: true, weekDays: data.weekDays }), { headers: JSON_HEADERS });
    }

    if (data.lastDate === yesterday) {
      data.streak = (data.streak || 0) + 1;
    } else {
      data.streak = 1;
    }
    data.lastDate = today;

    // Track last 7 days
    if (!Array.isArray(data.weekDays)) data.weekDays = [];
    data.weekDays.push(today);
    if (data.weekDays.length > 7) data.weekDays = data.weekDays.slice(-7);

    await kv.set(key, data);
    return new Response(JSON.stringify({ streak: data.streak, todayPlayed: true, weekDays: data.weekDays }), { headers: JSON_HEADERS });
  }

  // --- Notification Settings ---
  if (url.pathname === "/api/ojjychess/settings/notifications" && req.method === "GET") {
    const user = await getChessUser(req);
    if (!user || user.isGuest) return new Response(JSON.stringify({ error: "login required" }), { status: 401, headers: JSON_HEADERS });
    const kv = await getKv();
    const userData = await kv.get(["chess_users", user.username.toLowerCase()]);
    const settings = (userData.value as any)?.notificationSettings || { friendRequests: true, messages: true, sounds: true };
    return new Response(JSON.stringify(settings), { headers: JSON_HEADERS });
  }

  if (url.pathname === "/api/ojjychess/settings/notifications" && req.method === "POST") {
    const user = await getChessUser(req);
    if (!user || user.isGuest) return new Response(JSON.stringify({ error: "login required" }), { status: 401, headers: JSON_HEADERS });
    try {
      const settings = await req.json();
      const kv = await getKv();
      const userKey = ["chess_users", user.username.toLowerCase()];
      const userData = await kv.get(userKey);
      if (!userData.value) return new Response(JSON.stringify({ error: "user not found" }), { status: 404, headers: JSON_HEADERS });
      await kv.set(userKey, { ...(userData.value as any), notificationSettings: {
        friendRequests: !!settings.friendRequests,
        messages: !!settings.messages,
        sounds: !!settings.sounds,
      }});
      return new Response(JSON.stringify({ ok: true }), { headers: JSON_HEADERS });
    } catch { return new Response(JSON.stringify({ error: "invalid request" }), { status: 400, headers: JSON_HEADERS }); }
  }

  // --- WebSocket endpoint for online play ---
  if (url.pathname === "/api/ojjychess/ws") {
    const token = url.searchParams.get("token");
    if (!token) return new Response("Missing token", { status: 401 });
    const user = await getChessUserByToken(token);
    if (!user) return new Response("Invalid token", { status: 401 });
    const { socket, response } = Deno.upgradeWebSocket(req);
    handleWebSocket(socket, user.username);
    return response;
  }

  // --- Game history endpoint ---
  if (url.pathname === "/api/ojjychess/games" && req.method === "GET") {
    const user = await getChessUser(req);
    if (!user) return new Response(JSON.stringify({ error: "login required" }), { status: 401, headers: JSON_HEADERS });
    const kv = await getKv();
    const games: any[] = [];
    const iter = kv.list({ prefix: ["chess_games", user.username.toLowerCase()] });
    for await (const entry of iter) {
      games.push(entry.value);
    }
    games.sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0));
    return new Response(JSON.stringify(games.slice(0, 200)), { headers: JSON_HEADERS });
  }

  // Record a bot game
  if (url.pathname === "/api/ojjychess/games" && req.method === "POST") {
    const user = await getChessUser(req);
    if (!user || user.isGuest) return new Response(JSON.stringify({ error: "login required" }), { status: 401, headers: JSON_HEADERS });
    try {
      const body = await req.json();
      const { white, black, winner, result, timeControl, moves, startedAt, endedAt } = body;
      if (!white || !black || !result) return new Response(JSON.stringify({ error: "missing fields" }), { status: 400, headers: JSON_HEADERS });
      const kv = await getKv();
      const gameId = crypto.randomUUID();
      const gameRecord = { gameId, white, black, winner: winner || null, result, timeControl: timeControl || "bot", moves: moves || [], startedAt: startedAt || Date.now(), endedAt: endedAt || Date.now() };
      await kv.set(["chess_games", user.username.toLowerCase(), gameId], gameRecord);

      // Update stats
      const userKey = ["chess_users", user.username.toLowerCase()];
      const userData = await kv.get(userKey);
      if (userData.value) {
        const uv = userData.value as any;
        const stats = uv.stats || { wins: 0, losses: 0, draws: 0 };
        const myColor = white.toLowerCase() === user.username.toLowerCase() ? "w" : "b";
        if (!winner) stats.draws++;
        else if (winner === myColor) stats.wins++;
        else stats.losses++;
        await kv.set(userKey, { ...uv, stats });
      }

      return new Response(JSON.stringify({ ok: true, gameId }), { headers: JSON_HEADERS });
    } catch { return new Response(JSON.stringify({ error: "invalid request" }), { status: 400, headers: JSON_HEADERS }); }
  }

  // --- Puzzle stats ---
  if (url.pathname === "/api/ojjychess/puzzles/stats" && req.method === "GET") {
    const user = await getChessUser(req);
    if (!user) return new Response(JSON.stringify({ xp: 0, streak: 0 }), { headers: JSON_HEADERS });
    const kv = await getKv();
    const data = await kv.get(["chess_puzzle_stats", user.username.toLowerCase()]);
    const stats = (data.value as any) || { xp: 0, streak: 0 };
    return new Response(JSON.stringify(stats), { headers: JSON_HEADERS });
  }

  // --- Puzzle result ---
  if (url.pathname === "/api/ojjychess/puzzles/result" && req.method === "POST") {
    const user = await getChessUser(req);
    if (!user) return new Response(JSON.stringify({ error: "login required" }), { status: 401, headers: JSON_HEADERS });
    try {
      const { solved, rating } = await req.json();
      const r = typeof rating === "number" ? rating : 500;
      const kv = await getKv();
      const key = ["chess_puzzle_stats", user.username.toLowerCase()];
      const existing = await kv.get(key);
      const stats = (existing.value as any) || { xp: 0, streak: 0, solved: 0, attempted: 0 };

      // XP scales with difficulty: easy puzzles give more XP, hard puzzles give less but cost more on fail
      // Gain: 20 - floor(rating/100), clamped to [3, 18]
      // Loss: floor(rating/200) + 1, clamped to [2, 10]
      const gain = Math.max(3, Math.min(18, 20 - Math.floor(r / 100)));
      const loss = Math.max(2, Math.min(10, Math.floor(r / 200) + 1));

      stats.attempted = (stats.attempted || 0) + 1;
      if (solved) {
        stats.xp = (stats.xp || 0) + gain;
        stats.streak = (stats.streak || 0) + 1;
        stats.solved = (stats.solved || 0) + 1;
      } else {
        stats.xp = Math.max(0, (stats.xp || 0) - loss);
        stats.streak = 0;
      }

      await kv.set(key, stats);
      return new Response(JSON.stringify(stats), { headers: JSON_HEADERS });
    } catch { return new Response(JSON.stringify({ error: "invalid request" }), { status: 400, headers: JSON_HEADERS }); }
  }

  // --- Puzzle leaderboard ---
  if (url.pathname === "/api/ojjychess/puzzles/leaderboard" && req.method === "GET") {
    const kv = await getKv();
    const entries: any[] = [];
    const iter = kv.list({ prefix: ["chess_puzzle_stats"] });
    for await (const entry of iter) {
      const val = entry.value as any;
      const username = (entry.key[1] as string);
      // Only include users with XP > 0
      if (val && val.xp > 0) {
        // Look up display name from user record
        const userRecord = await kv.get(["chess_users", username]);
        const displayName = userRecord.value ? (userRecord.value as any).username : username;
        entries.push({ username: displayName, xp: val.xp, solved: val.solved || 0 });
      }
    }
    entries.sort((a: any, b: any) => b.xp - a.xp);
    return new Response(JSON.stringify(entries.slice(0, 25)), { headers: JSON_HEADERS });
  }

  // --- Poll endpoint ---
  if (url.pathname === "/api/ojjychess/poll" && req.method === "GET") {
    const user = await getChessUser(req);
    if (!user || user.isGuest) return new Response(JSON.stringify({ error: "login required" }), { status: 401, headers: JSON_HEADERS });
    const kv = await getKv();
    const selfKey = user.username.toLowerCase();

    // Update online presence (60s TTL)
    await kv.set(["chess_online", selfKey], { lastSeen: Date.now() }, { expireIn: 60000 });

    // Count unread messages
    let unreadMessages = 0;
    const convIter = kv.list({ prefix: ["chess_conversations", selfKey] });
    for await (const entry of convIter) {
      unreadMessages += (entry.value as any).unreadCount || 0;
    }

    // Count pending friend requests
    let pendingFriendRequests = 0;
    const reqIter = kv.list({ prefix: ["chess_friend_requests", selfKey] });
    for await (const entry of reqIter) {
      pendingFriendRequests++;
    }

    return new Response(JSON.stringify({ unreadMessages, pendingFriendRequests }), { headers: JSON_HEADERS });
  }

  // Check auth for everything else
  if (!await isAuthenticated(req)) {
    return new Response(null, {
      status: 302,
      headers: { "Location": "/login" },
    });
  }

  if (url.pathname === "/feedback") {
    return new Response(buildFeedbackPage((await getSessionToken(req))!), {
      headers: { "Content-Type": "text/html", "Cache-Control": "no-store", ...HTML_HEADERS },
    });
  }

  // Serve actual hub page at /hub
  if (url.pathname === "/apps") {
    const token = (await getSessionToken(req))!;
    return new Response(buildAppsPage(token), {
      headers: { "Content-Type": "text/html", "Cache-Control": "no-store", ...HTML_HEADERS },
    });
  }

  if (url.pathname === "/hub") {
    const token = (await getSessionToken(req))!;
    const info = (await getSession(req))!;
    return new Response(buildHubPage(token, await isAdmin(req), info.account === "@owner" ? OWNER_USERNAME : info.account || ""), {
      headers: { "Content-Type": "text/html", "Cache-Control": "no-store", ...HTML_HEADERS },
    });
  }

  if (["/people", "/profile", "/account"].includes(url.pathname)) {
    const page = url.pathname.slice(1) as "people" | "profile" | "account";
    const username = url.searchParams.has("username") ? usernameKey(url.searchParams.get("username")) || "~missing" : "";
    return new Response(buildProfilePage((await getSessionToken(req))!, page, username), {
      headers: { "Content-Type": "text/html", "Cache-Control": "no-store", ...HTML_HEADERS },
    });
  }

  // The person's own stats page. Everyone gets it; it only ever shows the
  // caller their own numbers.
  if (url.pathname === "/me") {
    const token = (await getSessionToken(req))!;
    return new Response(buildMePage(token), {
      headers: { "Content-Type": "text/html", "Cache-Control": "no-store", ...HTML_HEADERS },
    });
  }

  if (url.pathname === "/api/me") {
    const info = await getSession(req);
    if (!info) return new Response("{}", { headers: { ...JSON_CT, "Cache-Control": "no-store" } });
    const expanded = await profileStats(info.code);
    const games = expanded.games
      .map((g) => ({ ...g, name: gameName(g.game), icon: !!HAS_ICON[g.game],
        iconUrl: HAS_ICON[g.game] ? iconUrl(g.game) : "" }))
      .sort((a, b) => b.ms - a.ms);
    const totalMs = games.reduce((n, g) => n + (g.ms || 0), 0);
    const totalOpens = games.reduce((n, g) => n + (g.opens || 0), 0);
    const first = games.reduce((m, g) => Math.min(m, g.first || Date.now()), Date.now());
    return new Response(JSON.stringify({
      ...expanded,
      label: info.label,
      games,
      totalMs,
      totalOpens,
      tried: games.length,
      since: games.length ? first : 0,
      top: games[0] ? { name: games[0].name, ms: games[0].ms } : null,
    }), { headers: { ...JSON_CT, "Cache-Control": "no-store" } });
  }

  // Landing page opens hub in about:blank
  if (url.pathname === "/" || url.pathname === "/index.html") {
    const token = (await getSessionToken(req))!;
    const launcher = `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>ojjy's game hub</title>
<link rel="stylesheet" href="/theme.css">
${THEME_SCRIPT}
${CLOAK_SCRIPT}
<style>html{background:var(--bg)}body{background:transparent}@keyframes fin{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}*{margin:0;padding:0;box-sizing:border-box}body{color:var(--text);font-family:'Segoe UI',system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;flex-direction:column;gap:1rem}h1{font-weight:300;letter-spacing:.05em;animation:fin .5s cubic-bezier(.16,1,.3,1) both}.fin2{animation:fin .5s cubic-bezier(.16,1,.3,1) .12s both}.fin3{animation:fin .5s cubic-bezier(.16,1,.3,1) .22s both}button{padding:.8rem 2rem;border:1px solid var(--border);border-radius:12px;background:var(--bg3);color:var(--text);font-size:1.1rem;cursor:pointer;transition:background .2s cubic-bezier(.4,0,.2,1),border-color .2s cubic-bezier(.4,0,.2,1),transform .12s cubic-bezier(.16,1,.3,1),box-shadow .25s cubic-bezier(.4,0,.2,1)}button:hover{background:var(--border);border-color:var(--accent);transform:translateY(-2px);box-shadow:0 8px 28px color-mix(in srgb,var(--accent) 22%,transparent)}button:active{transform:translateY(0) scale(.97)}button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}a{color:var(--accent);font-size:.9rem;transition:filter .15s}a:hover{filter:brightness(1.2)}a:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-delay:0s!important;transition-duration:.01ms!important;transition-delay:0s!important}}</style>
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0a1628">
</head><body data-token="${token}">
<h1>ojjy's game hub</h1>
<button class="fin2" onclick="var t=window.__hubToken?window.__hubToken():'${token}';window.__hubCloak?window.__hubCloak.openBlank(t):(window.location.href='/hub?token='+t)">open in about:blank</button>
<a class="fin3" href="/hub?token=${token}">or open normally</a>
${ANTI_INSPECT}
<script src="/bg.js"></script>
<script src="/cloak.js"></script>
<script src="/offline.js"></script>
</body></html>`;
    return new Response(launcher, {
      headers: { "Content-Type": "text/html", "Cache-Control": "no-store", ...HTML_HEADERS },
    });
  }

  // Serve game files statically (local first, then GitHub proxy)
  const resp = await serveDir(req, { fsRoot: "public" });

  if (resp.status === 404) {
    // File not on disk — proxy from GitHub raw content
    try {
      const ghHeaders: Record<string, string> = {};
      if (GITHUB_TOKEN) ghHeaders["Authorization"] = `token ${GITHUB_TOKEN}`;
      // raw.githubusercontent.com doesn't resolve directories to index.html
      let ghPath = url.pathname;
      if (ghPath.endsWith("/")) ghPath += "index.html";
      const ghResp = await fetch(`${GITHUB_RAW}${ghPath}`, { headers: ghHeaders });
      if (ghResp.ok) {
        const mime = getMime(ghPath);
        if (mime === "text/html") {
          const html = await ghResp.text();
          return new Response(injectGameHead(html, url.pathname), {
            headers: { "Content-Type": "text/html", "Cache-Control": "no-store", ...HTML_HEADERS },
          });
        }
        return new Response(ghResp.body, {
          headers: { "Content-Type": mime, "Cache-Control": "public, max-age=86400" },
        });
      }
    } catch { /* fall through to 404 */ }
  }

  // Inject anti-inspect into local HTML pages
  const ct = resp.headers.get("content-type") || "";
  if (ct.includes("text/html")) {
    const html = await resp.text();
    const injected = injectGameHead(html, url.pathname);
    const hdrs = new Headers(resp.headers);
    hdrs.delete("content-length");
    hdrs.set("Cache-Control", "no-store");
    for (const [k, v] of Object.entries(HTML_HEADERS)) hdrs.set(k, v);
    return new Response(injected, { status: resp.status, headers: hdrs });
  }

  // A missed navigation used to land on serveDir's plain-text "Not Found".
  // Anything that isn't a page — a missing sprite, say — keeps that, because a
  // styled HTML body in place of an image is worse than a bare 404.
  if (resp.status === 404 && (req.headers.get("accept") || "").includes("text/html")) {
    return new Response(NOT_FOUND_PAGE, {
      status: 404,
      headers: { "Content-Type": "text/html", "Cache-Control": "no-store", ...HTML_HEADERS },
    });
  }

  // Let non-HTML game assets cache normally
  return resp;
});
