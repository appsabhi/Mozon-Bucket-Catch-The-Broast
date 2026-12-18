/**
 * MOZON — "Bucket Catch The Broast" Server & Private Analytics Backend
 * 
 * Features:
 * - Enterprise Database Layer: Neon PostgreSQL
 * - Customer Offer Unlock & Verification Flow (Score 100+ -> Details -> Save Claim -> Reveal)
 * - Public Global Top 10 Leaderboard API with deterministic ranking & anti-cheat verification
 * - Anonymous first-party player identification & tracking
 * - Privacy-conscious analytics event tracking (page visits, game starts, completions, replays, CTAs)
 * - Private Owner Game Analytics Dashboard at /admin/game-analytics
 * - Fast, zero-dependency static file server
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const db = require("./db");
const { DEFAULT_OFFER, getOfferById, pickRandomOffer } = require("./offers");
const { getQrSigningSecret, createQrRedemptionToken, verifyQrRedemptionToken } = require("./qr_token");

let loggedMissingQrSecret = false;
function getConfiguredQrSecret() {
  const secret = getQrSigningSecret({ isProduction: isProductionServer });
  if (!secret && isProductionServer && !loggedMissingQrSecret) {
    loggedMissingQrSecret = true;
    console.error("QR_SIGNING_SECRET is not set (or under 16 characters): QR offer token generation is unavailable in production until QR_SIGNING_SECRET is configured.");
  }
  return secret;
}

function issueClaimQrToken(claimId, gameSessionId) {
  const secret = getConfiguredQrSecret();
  if (!secret || !claimId || !gameSessionId) return null;
  return createQrRedemptionToken(claimId, gameSessionId, secret);
}

function buildOfferPayload(row) {
  const base = (row && getOfferById(row.offer_id || row.assigned_offer_id)) || DEFAULT_OFFER;
  return {
    id: (row && (row.offer_id || row.assigned_offer_id)) || base.id,
    title: (row && row.offer_title) || base.title,
    badge: (row && row.offer_badge) || base.badge,
    highlight: base.highlight,
    subtitle: base.subtitle,
    message: (row && row.offer_message) || base.message,
    description: (row && row.offer_condition) || base.description,
    condition: (row && row.offer_condition) || base.condition || "",
    discountPercent: row && row.discount_percent !== undefined && row.discount_percent !== null
      ? Number(row.discount_percent)
      : (base.discountPercent || 0),
    minOrderValue: row && row.min_order_value !== undefined && row.min_order_value !== null
      ? Number(row.min_order_value)
      : (base.minOrderValue || 0),
    brand: base.brand,
    instructions: base.instructions
  };
}
const { GAME_FEATURES, GAME_CONFIG, calculateCatchPoints } = require("./game_config");

// Verification Engine: Validates chronological event log against server-side feature configuration
function verifyGameSession(events, durationSeconds, features = GAME_FEATURES, config = GAME_CONFIG) {
  let verifiedScore = 0;
  let verifiedCaught = 0;
  let verifiedMissed = 0;
  let consecutiveCatches = 0;
  const maxAllowedDurationMs = Math.max(10000, (durationSeconds + 5) * 1000);

  if (!Array.isArray(events)) {
    return { valid: false, message: "Events must be an array" };
  }

  let lastTimestamp = -1;

  for (const ev of events) {
    if (!ev || typeof ev !== "object" || typeof ev.type !== "string") {
      return { valid: false, message: "Invalid event structure" };
    }

    const t = typeof ev.timestamp === "number" ? ev.timestamp : 0;
    if (t < 0 || t > maxAllowedDurationMs) {
      return { valid: false, message: "Event timestamp out of session bounds" };
    }
    if (t < lastTimestamp) {
      return { valid: false, message: "Event timestamps must be chronological" };
    }
    lastTimestamp = t;

    if (ev.type === "miss") {
      // Safe avoidance for bomb: no penalty, no miss, no combo reset
      if (ev.itemType === "bomb") {
        continue;
      }
      verifiedMissed++;
      // Combo resets on food miss (normal or golden mandi)
      consecutiveCatches = 0;
      continue;
    }

    if (ev.type === "catch") {
      if (ev.itemType === "bomb") {
        // Bomb caught: deducts 10 points (never multiplied), floor at 0, resets combo, does NOT add miss, does NOT increment food caught
        if (features.bomb) {
          const penalty = config.bombPoints !== undefined ? config.bombPoints : -10;
          verifiedScore = Math.max(0, verifiedScore + penalty);
        }
        consecutiveCatches = 0;
        continue;
      }

      verifiedCaught++;
      consecutiveCatches++;

      const scoring = calculateCatchPoints(ev.itemType, consecutiveCatches, features, config, verifiedScore);
      verifiedScore += scoring.awardedPoints;
      continue;
    }

    return { valid: false, message: `Unknown event type: ${ev.type}` };
  }

  return {
    valid: true,
    verifiedScore,
    verifiedCaught,
    verifiedMissed
  };
}
const dbReadyPromise = db.init();
// Attach a handler immediately to avoid an unhandled rejection during cold start;
// request handlers and local startup still observe the original rejection.
dbReadyPromise.catch(() => {});

const PORT = parseInt(process.env.PORT || "3000", 10);

const isProductionServer = (
  process.env.NODE_ENV === "production" ||
  process.env.CONTEXT === "production" ||
  process.env.VERCEL_ENV === "production" ||
  ((Boolean(process.env.NETLIFY) || Boolean(process.env.VERCEL)) && process.env.NODE_ENV !== "test" && process.env.LOCAL_DEV !== "1")
);

// Developer-only actions (dev score injection, rate-limit bypass) are available ONLY on a
// local, non-production server. On Vercel/Netlify (or NODE_ENV=production) they are refused
// server-side regardless of what the client sends.
const DEV_TOOLS_ENABLED = !isProductionServer;

// -----------------------------------------------------------------------------
// Demo player entry (client demonstrations only)
// Name-only sign-in without MSG91 / OTP / captcha. It exists ONLY on a local, non-production
// server (set DEMO_PLAYER_ENTRY=0 to turn it off locally as well). On Vercel, Netlify or
// NODE_ENV=production it is unavailable whatever the configuration, and demo sessions are refused.
// Demo identities are kept apart from verified customers:
//   - player ids start with "demo_"; sessions store the marker "demo" instead of a mobile number,
//     so they never satisfy the verified-customer rules (admin customers list, staff claims);
//   - a production server rejects demo session cookies (getPlayerSession) and hides demo players
//     from the public leaderboard.
// Everything after sign-in (game-session nonces, event-log score verification, rate limits,
// duplicate protection, offer claims) is the unchanged production code path.
// -----------------------------------------------------------------------------
// On by default locally because MSG91's hCaptcha refuses localhost, so OTP cannot be sent there.
const DEMO_PLAYER_ENTRY_ENABLED = !isProductionServer && process.env.DEMO_PLAYER_ENTRY !== "0";
const DEMO_SESSION_MARKER = "demo";
const DEMO_PLAYER_ID_PREFIX = "demo_";
const DEMO_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const DEMO_ENTRY_LIMIT = 10; // demo sign-ins per client address per window
const DEMO_ENTRY_WINDOW_MS = 10 * 60 * 1000;
const demoEntryRateMap = new Map(); // client address -> recent demo sign-in timestamps

function isDemoPlayerId(playerId) {
  return typeof playerId === "string" && playerId.startsWith(DEMO_PLAYER_ID_PREFIX);
}

// Sliding-window attempt limiter (per process: a backstop; an edge/WAF rule is the primary limit)
const OTP_ATTEMPT_LIMIT = 10;
const OTP_ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
const otpAttemptMap = new Map();
function clientKey(req) {
  return (req.socket && req.socket.remoteAddress) || "unknown";
}
function allowAttempt(map, key, limit, windowMs) {
  const now = Date.now();
  const recent = (map.get(key) || []).filter((t) => now - t < windowMs);
  if (recent.length >= limit) {
    map.set(key, recent);
    return false;
  }
  recent.push(now);
  map.set(key, recent);
  return true;
}

// Accepted OTP access tokens are remembered by hash for 15 minutes; a repeat is refused.
const usedAccessTokens = new Map(); // sha256(token) -> expiry (ms)
function accessTokenKey(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}
function isUsedAccessToken(token) {
  const now = Date.now();
  for (const [key, expiry] of usedAccessTokens) {
    if (expiry <= now) usedAccessTokens.delete(key);
  }
  return usedAccessTokens.has(accessTokenKey(token));
}
function markAccessTokenUsed(token) {
  usedAccessTokens.set(accessTokenKey(token), Date.now() + 15 * 60 * 1000);
}

// Demo players (demo_ ids or the "demo" marker) may never claim offers, in any environment
async function isDemoPlayerRequest(req) {
  const session = await getPlayerSession(req);
  return Boolean(session && (session.mobile_number === DEMO_SESSION_MARKER || isDemoPlayerId(session.player_id)));
}

function allowDemoEntry(req) {
  const key = (req.socket && req.socket.remoteAddress) || "unknown";
  const now = Date.now();
  const recent = (demoEntryRateMap.get(key) || []).filter((t) => now - t < DEMO_ENTRY_WINDOW_MS);
  if (recent.length >= DEMO_ENTRY_LIMIT) {
    demoEntryRateMap.set(key, recent);
    return false;
  }
  recent.push(now);
  demoEntryRateMap.set(key, recent);
  return true;
}

// Public MSG91 widget settings for OTP sign-in come from the deployment environment. They are
// never hard-coded in the page, so this project cannot ship another brand's widget credentials.
function getOtpWidgetConfig() {
  const widgetId = String(process.env.MSG91_WIDGET_ID || "").trim();
  const tokenAuth = String(process.env.MSG91_TOKEN_AUTH || "").trim();
  return widgetId && tokenAuth ? { widgetId, tokenAuth } : null;
}

// Tells the page which player sign-in to show; contains no secrets.
function getPlayerEntryMode() {
  return DEMO_PLAYER_ENTRY_ENABLED
    ? { entryMode: "demo" }
    : { entryMode: "otp", otp: getOtpWidgetConfig() };
}

// Player OTP sign-in verifies MSG91 access tokens server-side and cannot work without the Authkey.
if (isProductionServer && !(process.env.MSG91_AUTH_KEY || process.env.MSG91_AUTHKEY)) {
  console.error("MSG91_AUTHKEY is not set: player OTP sign-in (POST /api/auth/msg91) will return HTTP 503 until it is configured and the site is redeployed.");
}

const INSECURE_DEFAULT_PASSWORDS = new Set([
  "soofi_admin_2026",
  "admin",
  "password",
  "123456",
  "admin123",
  "root"
]);

function getValidatedAdminPassword() {
  const envPass = process.env.ADMIN_PASSWORD ? String(process.env.ADMIN_PASSWORD).trim() : "";
  if (isProductionServer) {
    if (!envPass) {
      return null;
    }
    if (INSECURE_DEFAULT_PASSWORDS.has(envPass) || envPass.length < 10) {
      return null;
    }
    return envPass;
  }
  return envPass || "soofi_admin_2026";
}

function getValidatedScannerPasscode() {
  const raw = process.env.SCANNER_PASSCODE || process.env.SCANNER_PASSWORD || "";
  const envPass = raw ? String(raw).trim() : "";
  if (isProductionServer) {
    if (!envPass) return null;
    if (INSECURE_DEFAULT_PASSWORDS.has(envPass) || envPass.length < 6) return null;
    return envPass;
  }
  return envPass || "mozon_scan_2026";
}

// In-memory rate limiting and event deduplication
const submissionRateMap = new Map(); // playerId -> lastSubmissionTimestamp
const playerNameRateMap = new Map(); // playerId -> lastPlayerNameSaveTimestamp
const eventDedupMap = new Map();      // hash -> timestamp

// Helper: Parse JSON body
function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    // If body was already parsed into object or string by serverless runtime/adapter
    if (req.body !== undefined && req.body !== null) {
      if (typeof req.body === "object") return resolve(req.body);
      if (typeof req.body === "string") {
        if (!req.body.trim()) return resolve({});
        try {
          return resolve(JSON.parse(req.body));
        } catch (err) {
          return reject(new Error("Invalid JSON"));
        }
      }
    }

    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1e6) { // 1MB limit
        req.destroy();
        reject(new Error("Payload too large"));
      }
    });
    req.on("end", () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (err) {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

// Helper: Send JSON response
function sendJson(res, statusCode, data, headers = {}) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    ...headers
  });
  res.end(JSON.stringify(data));
}

// Customer Offer Management helpers (admin dashboard).
function getOfferMinScore() {
  return Math.max(100, GAME_CONFIG.offerEligibilityScore || 100);
}

function formatIndianMobileDisplay(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (/^91[6-9]\d{9}$/.test(digits)) return `+91 ${digits.slice(2, 7)} ${digits.slice(7)}`;
  return digits ? `+${digits}` : null;
}

function isPlaceholderPlayerName(name) {
  return !name || /^(Anonymous Feast Guest|(?:Mandi|Mozon)Guest(_\w*)?|Customer)$/.test(name);
}

// Verified customers for Customer Offer Management ($1 = minimum qualifying score).
// owner:     each player identity -> the MSG91-verified mobile that created it (first session).
//            player_sessions rows exist only after server-side MSG91 verification.
// games:     qualifying leaderboard rows of those identities.
// customers: one row per verified mobile, grouping every identity and name it played under.
const VERIFIED_CUSTOMERS_SQL = `
  WITH owner AS (
    SELECT DISTINCT ON (s.player_id) s.player_id, regexp_replace(s.mobile_number, '[^0-9]', '', 'g') AS mobile
    FROM player_sessions s
    ORDER BY s.player_id, s.created_at ASC
  ),
  games AS (
    SELECT o.mobile, l.player_id, l.score, l.display_name, l.submitted_at
    FROM leaderboard l
    JOIN owner o ON o.player_id = l.player_id
    WHERE l.score >= $1 AND o.mobile ~ '^91[6-9][0-9]{9}$'
  ),
  customers AS (
    SELECT g.mobile,
           MAX(g.score) AS best_score,
           COUNT(*) AS qualifying_games,
           MAX(g.submitted_at) AS last_at,
           ARRAY_AGG(DISTINCT g.player_id) AS player_ids,
           ARRAY_AGG(g.display_name ORDER BY g.submitted_at DESC) AS names,
           (SELECT ARRAY_AGG(p.profile_name ORDER BY p.updated_at DESC)
              FROM players p
             WHERE p.profile_name IS NOT NULL
               AND p.player_id IN (SELECT g2.player_id FROM games g2 WHERE g2.mobile = g.mobile)) AS profile_names
    FROM games g
    GROUP BY g.mobile
  )
`;

// Customer display name from the names used with one verified mobile: saved profile names first,
// then the name given on a claim, then game names (latest first). Guest placeholders are skipped.
function describeCustomerNames(profileNames, gameNames, claimName) {
  const seen = new Set();
  const ordered = [];
  for (const value of [...(profileNames || []), claimName, ...(gameNames || [])]) {
    const trimmed = (value || "").trim();
    if (isPlaceholderPlayerName(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(trimmed);
  }
  return { name: ordered[0] || null, otherNames: ordered.slice(1, 6) };
}

// Helper: Sanitize string
function sanitizeString(str, maxLen = 32) {
  if (typeof str !== "string") return "";
  return str.replace(/<[^>]*>?/gm, "").trim().substring(0, maxLen);
}

// -----------------------------------------------------------------------------
// Admin sessions
// The raw session token only ever lives in the HttpOnly `soofi_admin_session` cookie.
// The database stores its SHA-256 hash (in admin_sessions.session_token), so a leaked
// table row cannot be replayed as a cookie. Logout deletes the row (revocation).
// -----------------------------------------------------------------------------
const ADMIN_SESSION_COOKIE = "soofi_admin_session";
const ADMIN_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const ADMIN_TOKEN_PATTERN = /^[a-f0-9]{64}$/;

function hashAdminToken(rawToken) {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

function isLoopbackAddress(addr) {
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function isHttpsRequest(req) {
  if (isProductionServer || (req && req.socket && req.socket.encrypted)) return true;
  const peer = req && req.socket && req.socket.remoteAddress;
  if (!isLoopbackAddress(peer)) return false;
  const protoHeader = req && req.headers ? req.headers["x-forwarded-proto"] : "";
  const firstProto = String(protoHeader || "").split(",")[0].trim().toLowerCase();
  return firstProto === "https";
}

function adminSessionCookie(token, maxAgeSeconds, req = null) {
  const attributes = [
    `${ADMIN_SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSeconds}`
  ];
  if (isHttpsRequest(req)) attributes.push("Secure");
  return attributes.join("; ");
}

// Returns { status: "valid", expiresAt } | { status: "missing" } | { status: "invalid" } | { status: "error" }
async function getAdminSession(req) {
  const rawToken = getCookieValue(req, ADMIN_SESSION_COOKIE);
  if (!rawToken) return { status: "missing" };
  if (!ADMIN_TOKEN_PATTERN.test(rawToken)) return { status: "invalid" };
  try {
    const row = await db.queryOne(
      "SELECT expires_at FROM admin_sessions WHERE session_token = $1 AND expires_at > $2",
      [hashAdminToken(rawToken), new Date().toISOString()]
    );
    if (!row) return { status: "invalid" };
    const expiresAt = row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at);
    return { status: "valid", expiresAt };
  } catch (_) {
    return { status: "error" };
  }
}

// Server-side authorization gate for every admin-only API. Cookie-only: no bearer tokens.
async function checkAdminAuth(req) {
  const session = await getAdminSession(req);
  return session.status === "valid";
}

// -----------------------------------------------------------------------------
// Separate QR Scanner authorization sessions (soofi_scanner_session)
// Allows /admin/scanner staff to authorize QR preview & redemption without
// accessing the main admin analytics dashboard or non-QR admin APIs.
// -----------------------------------------------------------------------------
const SCANNER_SESSION_COOKIE = "soofi_scanner_session";
const SCANNER_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function createScannerSessionToken(expiresAtMs) {
  const secret = getConfiguredQrSecret();
  if (!secret) return null;
  const payload = Buffer.from(JSON.stringify({
    typ: "scanner",
    iat: Date.now(),
    exp: expiresAtMs,
    jti: crypto.randomBytes(16).toString("hex")
  }), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`scanner-session-v1:scanner1.${payload}`)
    .digest("base64url");
  return `scanner1.${payload}.${sig}`;
}

function verifyScannerSessionToken(rawToken) {
  if (typeof rawToken !== "string") return { valid: false };
  const parts = rawToken.trim().split(".");
  if (parts.length !== 3 || parts[0] !== "scanner1") return { valid: false };
  const [, payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return { valid: false };
  const secret = getConfiguredQrSecret();
  if (!secret) return { valid: false };
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(`scanner-session-v1:scanner1.${payloadB64}`)
    .digest();
  let actualSig;
  try {
    actualSig = Buffer.from(sigB64, "base64url");
  } catch (_) {
    return { valid: false };
  }
  if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
    return { valid: false };
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch (_) {
    return { valid: false };
  }
  if (!parsed || parsed.typ !== "scanner" || typeof parsed.exp !== "number" || parsed.exp <= Date.now()) {
    return { valid: false };
  }
  return { valid: true, expiresAt: new Date(parsed.exp).toISOString() };
}

function scannerSessionCookie(token, maxAgeSeconds, req = null) {
  const attributes = [
    `${SCANNER_SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSeconds}`
  ];
  if (isHttpsRequest(req)) attributes.push("Secure");
  return attributes.join("; ");
}

async function checkScannerAuth(req) {
  const rawToken = getCookieValue(req, SCANNER_SESSION_COOKIE);
  if (!rawToken) return false;
  return verifyScannerSessionToken(rawToken).valid;
}

const PLAYER_SESSION_COOKIE = "soofi_player_session";
const PLAYER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function normalizeIndianMobile(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !/^\+?[\d\s().-]+$/.test(trimmed)) return null;
  let digits = trimmed.replace(/\D/g, "");
  if (digits.startsWith("0091")) digits = digits.slice(2);
  if (digits.length === 10) digits = `91${digits}`;
  if (!/^91[6-9]\d{9}$/.test(digits)) return null;
  return digits;
}

// MSG91 verifyAccessToken (called server-side with the Authkey) returns
// { type: "success", message: "<verified identifier>" } on success and
// { type: "error", message: "...", code } on rejection. Only `message` is read, and the
// caller still requires it to normalize to a valid Indian mobile AND to equal the number
// the OTP was requested for. Anything else (e.g. a request id) fails closed with 503.
function extractMsg91VerifiedMobile(verification) {
  if (!verification || verification.type !== "success") return null;
  return typeof verification.message === "string" ? verification.message : null;
}

// Diagnostic for unexpected MSG91 success payloads: logs key names and value types only,
// never values, so no token, Authkey, or mobile number is ever written to logs.
function describeMsg91PayloadShape(payload) {
  if (!payload || typeof payload !== "object") return typeof payload;
  return Object.entries(payload)
    .map(([key, value]) => `${key}:${Array.isArray(value) ? "array" : typeof value}`)
    .join(",");
}

function isSameOriginRequest(req) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (typeof origin !== "string" || !host) return false;
  try {
    const parsedOrigin = new URL(origin);
    const expectedProtocol = isHttpsRequest(req) ? "https:" : "http:";
    return parsedOrigin.protocol === expectedProtocol && parsedOrigin.host.toLowerCase() === String(host).toLowerCase();
  } catch (_) {
    return false;
  }
}

function getCookieValue(req, cookieName) {
  const cookieHeader = req.headers.cookie || "";
  for (const item of cookieHeader.split(";")) {
    const separator = item.indexOf("=");
    if (separator < 0) continue;
    if (item.slice(0, separator).trim() === cookieName) {
      return item.slice(separator + 1).trim();
    }
  }
  return "";
}

async function getPlayerSession(req, { throwOnDatabaseError = false } = {}) {
  const rawToken = getCookieValue(req, PLAYER_SESSION_COOKIE);
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(rawToken)) return null;
  const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
  const nowIso = new Date().toISOString();
  try {
    const session = await db.queryOne(
      "SELECT player_id, mobile_number, expires_at FROM player_sessions WHERE session_token_hash = $1 AND revoked_at IS NULL AND expires_at > $2",
      [tokenHash, nowIso]
    );
    // Demo sessions are valid only where demo entry is enabled (never on a production server).
    if (session && (session.mobile_number === DEMO_SESSION_MARKER || isDemoPlayerId(session.player_id)) && !DEMO_PLAYER_ENTRY_ENABLED) {
      return null;
    }
    return session;
  } catch (error) {
    if (throwOnDatabaseError) throw error;
    return null;
  }
}

function playerSessionCookie(token, maxAgeSeconds, req = null) {
  const attributes = [
    `${PLAYER_SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`
  ];
  if (isHttpsRequest(req)) attributes.push("Secure");
  return attributes.join("; ");
}

// Helper: MIME types for static serving
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff"
};

// Public static allowlist: the game page, its scripts/styles, and image/font assets.
// Source files, tests, scripts, data files, migrations and .env are never served.
const PUBLIC_STATIC_FILES = new Set(["/index.html", "/app.js", "/styles.css", "/game_config.js", "/offers.js", "/popup.js", "/qr_code.js"]);
// Nested folders are allowed (e.g. /assets/images/broast/thigh.png); folder names cannot contain dots.
const PUBLIC_ASSET_PATTERN = /^\/assets\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:png|jpe?g|svg|ico|woff2?)$/i;

function isPublicStaticPath(requestPath) {
  if (typeof requestPath !== "string" || requestPath.includes("..") || requestPath.includes("\\")) return false;
  return PUBLIC_STATIC_FILES.has(requestPath) || PUBLIC_ASSET_PATTERN.test(requestPath);
}

// Serve static file
function serveStaticFile(req, res, filePath) {
  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("404 Not Found");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";

    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": stats.size,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": ext === ".png" || ext === ".jpg" ? "public, max-age=86400" : "no-cache"
    });

    const stream = fs.createReadStream(filePath);
    stream.pipe(res);
  });
}

// Serve Private Admin Analytics Dashboard HTML
function serveAdminDashboardHtml(res) {
  const adminHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Game Analytics Dashboard — MOZON</title>
  <link rel="icon" type="image/png" href="/assets/images/branding/mozon_fav.png">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Work+Sans:wght@600;700;800&display=swap" rel="stylesheet">
  <style>
    :root {
      --stage-center: #6d0306;
      --stage-edge: #440103;
      --mozon-red: #5c0204;
      --gold-500: #F6ED08;
      --gold-300: #FFF64D;
      --gold-600: #D4A82A;
      --cream-50: #FFFDF5;
      --sand-200: #F3ECE2;
      --brown-900: #5c0204;
      --text-muted: rgba(255, 253, 245, 0.74);
      --chip-bg: rgba(255, 253, 245, 0.08);
      --chip-line: rgba(212, 168, 42, 0.34);
      --border-gold: rgba(212, 168, 42, 0.48);
      --surface-card: #470103;
      --surface-inner: #380102;
      --success: #5BD08F;
      --danger: #FF8A80;
      --sans: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      --font-display: "Work Sans", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: var(--sans);
      background-color: var(--mozon-red);
      background-image: radial-gradient(circle at 50% 0%, var(--stage-center), var(--mozon-red) 55%, var(--stage-edge) 100%);
      background-attachment: fixed;
      color: var(--cream-50);
      min-height: 100vh;
      padding: 24px 20px;
      -webkit-font-smoothing: antialiased;
    }
    .container { max-width: 1200px; margin: 0 auto; }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding-bottom: 18px;
      border-bottom: 1px solid var(--chip-line);
      margin-bottom: 24px;
      flex-wrap: wrap;
      gap: 14px;
    }
    .header-left { display: flex; align-items: center; gap: 14px; min-width: 0; }
    .brand-logo { height: 42px; width: auto; object-fit: contain; flex-shrink: 0; }
    .title-wrap { min-width: 0; }
    .title-wrap h1 {
      font-family: var(--font-display);
      font-size: clamp(18px, 2.4vw, 22px);
      font-weight: 700;
      color: var(--gold-500);
      letter-spacing: 0.01em;
      line-height: 1.2;
    }
    .title-wrap p { font-size: 12px; color: var(--text-muted); margin-top: 2px; }
    .header-actions { display: flex; align-items: center; gap: 10px; }
    .btn {
      min-height: 36px;
      padding: 8px 18px;
      border-radius: 999px;
      font-family: var(--sans);
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      transition: transform 0.15s ease, border-color 0.2s ease, background-color 0.2s ease;
    }
    .btn-gold {
      background: var(--gold-500);
      color: var(--brown-900);
      border: 1px solid rgba(212, 168, 42, 0.75);
    }
    .btn-gold:hover { background: var(--gold-300); transform: translateY(-1px); }
    .btn-outline {
      background: rgba(56, 1, 2, 0.72);
      border: 1px solid var(--border-gold);
      color: var(--cream-50);
    }
    .btn-outline:hover {
      background: rgba(246, 237, 8, 0.14);
      border-color: var(--gold-500);
      color: var(--gold-500);
    }
    .btn:focus-visible, .login-btn:focus-visible, .claim-btn:focus-visible {
      outline: 2px solid var(--gold-500);
      outline-offset: 2px;
    }

    /* Login Form Card */
    .login-overlay {
      display: flex;
      justify-content: center;
      align-items: center;
      min-height: 62vh;
      padding: 12px 0;
    }
    .login-card {
      background: var(--surface-card);
      color: var(--cream-50);
      padding: 32px clamp(20px, 5vw, 32px);
      border-radius: 22px;
      max-width: 410px;
      width: 100%;
      text-align: center;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
      border: 1px solid var(--border-gold);
      border-top: 5px solid var(--gold-600);
    }
    .login-card h2 {
      font-family: var(--font-display);
      font-size: 22px;
      font-weight: 700;
      margin-bottom: 8px;
      color: var(--gold-500);
    }
    .login-card p { font-size: 13.5px; color: var(--text-muted); margin-bottom: 22px; line-height: 1.5; }
    .input-field {
      width: 100%;
      min-height: 48px;
      padding: 12px 16px;
      border-radius: 12px;
      background: var(--surface-inner);
      border: 1px solid var(--border-gold);
      font-family: var(--sans);
      font-size: 14px;
      color: var(--cream-50);
      outline: none;
      margin-bottom: 16px;
      box-sizing: border-box;
      transition: border-color 0.2s ease, box-shadow 0.2s ease;
    }
    .input-field:focus {
      border-color: var(--gold-500);
      box-shadow: 0 0 0 3px rgba(246, 237, 8, 0.2);
    }
    .input-field::placeholder { color: rgba(255, 253, 245, 0.48); }
    .login-btn {
      width: 100%;
      min-height: 48px;
      padding: 12px;
      background: var(--gold-500);
      color: var(--brown-900);
      border: 1px solid rgba(212, 168, 42, 0.75);
      border-radius: 999px;
      font-family: var(--font-display);
      font-weight: 700;
      font-size: 14px;
      cursor: pointer;
      letter-spacing: 0.08em;
      transition: background-color 0.18s ease, transform 0.15s ease;
    }
    .login-btn:hover { background: var(--gold-300); transform: translateY(-1px); }

    /* Dashboard Main View */
    .dashboard-view { display: none; }
    .metrics-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 14px;
      margin-bottom: 24px;
    }
    .metric-card {
      background: var(--surface-card);
      border: 1px solid var(--chip-line);
      border-radius: 16px;
      padding: 18px 16px;
      box-shadow: 0 8px 20px rgba(0, 0, 0, 0.22);
      transition: transform 0.18s ease, border-color 0.18s ease;
    }
    .metric-card:hover {
      transform: translateY(-2px);
      border-color: var(--gold-500);
    }
    .metric-label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.09em; color: var(--gold-600); margin-bottom: 6px; }
    .metric-val { font-family: var(--font-display); font-size: 28px; font-weight: 700; font-variant-numeric: tabular-nums; color: var(--cream-50); line-height: 1.1; margin-bottom: 4px; }
    .metric-sub { font-size: 11.5px; color: var(--text-muted); }

    /* Panels & Tables */
    .panel {
      background: var(--surface-card);
      border: 1px solid var(--chip-line);
      border-radius: 18px;
      padding: 22px 20px;
      margin-bottom: 24px;
      box-shadow: 0 12px 28px rgba(0, 0, 0, 0.28);
    }
    .panel-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 14px;
      flex-wrap: wrap;
      gap: 12px;
    }
    .panel-title {
      font-family: var(--font-display);
      font-size: 17px;
      font-weight: 700;
      color: var(--gold-500);
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .panel-meta { font-size: 12px; color: var(--text-muted); }
    .filter-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .filter-select, .filter-input {
      min-height: 40px;
      padding: 8px 14px;
      border-radius: 10px;
      background: var(--surface-inner);
      border: 1px solid var(--border-gold);
      color: var(--cream-50);
      font-family: var(--sans);
      font-size: 13px;
      outline: none;
      transition: border-color 0.2s ease, box-shadow 0.2s ease;
    }
    .filter-select:focus, .filter-input:focus {
      border-color: var(--gold-500);
      box-shadow: 0 0 0 3px rgba(246, 237, 8, 0.18);
    }
    .filter-select option { background: var(--surface-inner); color: var(--cream-50); }
    .filter-input::placeholder { color: rgba(255, 253, 245, 0.48); }
    .table-responsive {
      width: 100%;
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
      border: 1px solid var(--chip-line);
      border-radius: 12px;
      background: rgba(56, 1, 2, 0.45);
    }
    table { width: 100%; border-collapse: collapse; font-size: 13px; text-align: left; }
    th {
      padding: 12px 14px;
      background: var(--surface-inner);
      color: var(--gold-500);
      font-weight: 700;
      font-size: 11.5px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      border-bottom: 1px solid var(--border-gold);
      white-space: nowrap;
    }
    td {
      padding: 12px 14px;
      border-bottom: 1px solid rgba(212, 168, 42, 0.14);
      color: var(--cream-50);
      vertical-align: middle;
    }
    tbody tr:last-child td { border-bottom: none; }
    tr:hover td { background: rgba(246, 237, 8, 0.05); }
    .badge-rank {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 26px;
      height: 26px;
      border-radius: 50%;
      background: rgba(255, 253, 245, 0.1);
      color: var(--cream-50);
      font-weight: 800;
      font-size: 11px;
    }
    .badge-rank-1 { background: var(--gold-500); color: var(--brown-900); }
    .badge-rank-2 { background: #E5E7EB; color: #2B1717; }
    .badge-rank-3 { background: #D4A82A; color: #2B1717; }
    .badge-event {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 10.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    .offer-summary { font-size: 12.5px; color: var(--text-muted); margin: -4px 0 14px; }
    .offer-summary strong { color: var(--gold-500); }
    .offer-title-cell { font-weight: 700; color: var(--cream-50); }
    .offer-sub { display: block; font-size: 11.5px; font-weight: 500; color: var(--text-muted); margin-top: 3px; }
    .muted-value { color: var(--text-muted); font-style: italic; }
    .status-claimed { background: rgba(91, 208, 143, 0.16); color: var(--success); border: 1px solid rgba(91, 208, 143, 0.42); }
    .status-unclaimed { background: rgba(246, 237, 8, 0.14); color: var(--gold-500); border: 1px solid rgba(246, 237, 8, 0.42); }
    .claim-actions { display: flex; align-items: center; gap: 8px; margin-top: 8px; flex-wrap: wrap; }
    .claim-btn {
      min-height: 34px;
      padding: 6px 16px;
      background: var(--gold-500);
      color: var(--brown-900);
      border: 1px solid rgba(212, 168, 42, 0.75);
      border-radius: 999px;
      font-family: var(--sans);
      font-weight: 800;
      font-size: 12px;
      letter-spacing: 0.04em;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 0.18s ease, transform 0.15s ease;
    }
    .claim-btn:hover:not(:disabled) { background: var(--gold-300); transform: translateY(-1px); }
    .claim-btn:disabled { opacity: 0.6; cursor: wait; }
    .offer-search { min-width: 250px; }
    .offer-notice { font-size: 12.5px; color: var(--success); margin: -4px 0 12px; min-height: 0; }
    .offer-notice:empty { display: none; }

    .privacy-notice {
      padding: 14px 18px;
      background: var(--surface-inner);
      border: 1px solid var(--chip-line);
      border-left: 4px solid var(--gold-500);
      border-radius: 10px;
      font-size: 12px;
      color: var(--text-muted);
      line-height: 1.55;
    }

    .admin-footer {
      text-align: center;
      font-size: 11px;
      letter-spacing: 0.14em;
      color: var(--gold-600);
      opacity: 0.85;
      padding-top: 26px;
      padding-bottom: 14px;
      font-weight: 600;
    }

    @media (max-width: 1024px) {
      .metrics-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }

    @media (max-width: 768px) {
      body { padding: 14px 12px; }
      .header { flex-direction: row; flex-wrap: nowrap; align-items: center; justify-content: space-between; gap: 10px; padding-bottom: 14px; margin-bottom: 18px; }
      .header-left { flex: 1 1 auto; min-width: 0; gap: 10px; }
      .brand-logo { height: clamp(30px, 8.5vw, 38px); flex-shrink: 0; }
      .title-wrap { min-width: 0; }
      .title-wrap h1 { font-size: clamp(15px, 4.4vw, 19px); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .title-wrap p { display: none; }
      .header-actions { flex: 0 0 auto; }
      .header-actions .btn { padding: 7px 14px; white-space: nowrap; }
      .metrics-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin-bottom: 18px; }
      .metric-card { padding: 14px 12px; border-radius: 14px; }
      .metric-label { font-size: 10px; }
      .metric-val { font-size: 22px; }
      .panel { padding: 16px 14px; border-radius: 16px; margin-bottom: 18px; }
      .panel-title { font-size: 15.5px; }
      .filter-bar { width: 100%; }
      .filter-select, .filter-input, .offer-search { width: 100%; min-width: 0; }
      th, td { padding: 10px 11px; font-size: 12px; }
      .qr-scan-open-btn { width: 100%; justify-content: center; }
    }
  </style>
</head>
<body>
  <div class="container">
    <!-- Navigation Header -->
    <header class="header">
      <div class="header-left">
        <img src="/assets/images/branding/mozon_logo_wh.png" alt="MOZON Logo" class="brand-logo">
        <div class="title-wrap">
          <h1>MOZON Admin Dashboard</h1>
          <p>Bucket Catch The Broast · Analytics &amp; Offer Fulfillment</p>
        </div>
      </div>
      <div class="header-actions">
        <a id="scan-me-nav-btn" href="/admin/scanner" class="btn btn-gold" style="display: none; text-decoration: none;">SCAN ME</a>
        <button id="logout-btn" class="btn btn-outline" style="display: none;">Log Out</button>
      </div>
    </header>

    <!-- Login Form Card -->
    <div id="login-section" class="login-overlay" style="display: none;">
      <div class="login-card">
        <h2>Admin Sign In</h2>
        <p>Enter your MOZON admin password to view game analytics and customer offer redemptions.</p>
        <input type="password" id="admin-pass-input" class="input-field" placeholder="Enter admin password..." autocomplete="current-password">
        <button id="admin-login-btn" class="login-btn">ACCESS DASHBOARD</button>
        <p id="login-error" style="color: var(--danger); font-size: 12px; margin-top: 10px; display: none;"></p>
      </div>
    </div>

    <!-- Protected Dashboard View -->
    <div id="dashboard-section" class="dashboard-view">
      <!-- 1. Overview Metrics Cards -->
      <div class="metrics-grid" id="metrics-cards" hidden style="display: none;">
        <div class="metric-card"><div class="metric-label">Offers Claimed</div><div class="metric-val" id="metric-claims" style="color: var(--gold-500);">-</div><div class="metric-sub">Score 100+ verified</div></div>
        <div class="metric-card"><div class="metric-label">Unique Players</div><div class="metric-val" id="metric-players">-</div><div class="metric-sub">Verified &amp; active players</div></div>
        <div class="metric-card"><div class="metric-label">Page Visits</div><div class="metric-val" id="metric-visits">-</div><div class="metric-sub">Total impressions</div></div>
        <div class="metric-card"><div class="metric-label">Games Started</div><div class="metric-val" id="metric-starts">-</div><div class="metric-sub">Rounds initiated</div></div>
        <div class="metric-card"><div class="metric-label">Games Completed</div><div class="metric-val" id="metric-completes">-</div><div class="metric-sub">Completed rounds</div></div>
        <div class="metric-card"><div class="metric-label">Replays</div><div class="metric-val" id="metric-replays">-</div><div class="metric-sub">Play Again rounds</div></div>
        <div class="metric-card"><div class="metric-label">Abandoned</div><div class="metric-val" id="metric-abandons">-</div><div class="metric-sub">Left before 5 misses</div></div>
        <div class="metric-card"><div class="metric-label">Highest Score</div><div class="metric-val" id="metric-highscore">-</div><div class="metric-sub" id="metric-avgscore">Avg: -</div></div>
      </div>

      <!-- 1b. Customer Offer Management Panel -->
      <div class="panel" id="customer-offers-panel">
        <div class="panel-header">
          <h2 class="panel-title"><span>🎁</span> Customer Offer Management</h2>
          <div class="filter-bar">
            <input type="search" id="offer-search-input" class="filter-input offer-search" inputmode="tel" autocomplete="off" maxlength="16" placeholder="Search by mobile number..." aria-label="Search customers by mobile number">
          </div>
        </div>
        <p class="offer-summary" id="offer-summary">Verified mobile customers with a score of 100+</p>
        <p class="offer-notice" id="offer-notice" role="status" aria-live="polite"></p>
        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th>Registered Mobile</th>
                <th>Customer Name</th>
                <th>Highest Score</th>
                <th>Offer Details</th>
                <th>Claim Status</th>
              </tr>
            </thead>
            <tbody id="customer-offers-tbody">
              <tr><td colspan="5" style="text-align: center; color: var(--text-muted);">Loading customers...</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 2. Global Top 10 Leaderboard Panel -->
      <div class="panel">
        <div class="panel-header">
          <h2 class="panel-title"><span>🏆</span> Global Top 10 Leaderboard</h2>
          <span class="panel-meta">Tie-breaking: Score DESC, Submission Time ASC</span>
        </div>
        <div class="table-responsive">
          <table>
            <thead>
              <tr>
                <th style="width: 60px;">Rank</th>
                <th>Player Display Name</th>
                <th>Highest Score</th>
                <th>Broast Caught</th>
                <th>Submitted Date</th>
              </tr>
            </thead>
            <tbody id="top10-tbody">
              <tr><td colspan="5" style="text-align: center; color: var(--text-muted);">Loading leaderboard...</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Privacy & Retention Notice -->
      <div class="privacy-notice">
        <strong>Privacy &amp; Security Notice:</strong> All metrics and events recorded use pseudonymous, first-party browser identifiers. Customer offer claim information is stored in verified database storage solely for MOZON offer fulfillment.
      </div>
    </div>

    <!-- Branded Footer -->
    <footer class="admin-footer">
      MOZON · GROUP OF RESTAURANTS · BUCKET CATCH THE BROAST
    </footer>
  </div>

  <script src="/popup.js"></script>
  <script>
    // Admin auth is cookie-based: the HttpOnly soofi_admin_session cookie is sent automatically
    // with same-origin requests. No token is kept in localStorage/sessionStorage.
    try { sessionStorage.removeItem("soofi_admin_token"); } catch (_) {} // purge legacy token storage

    const loginSection = document.getElementById("login-section");
    const dashboardSection = document.getElementById("dashboard-section");
    const logoutBtn = document.getElementById("logout-btn");
    const passInput = document.getElementById("admin-pass-input");
    const loginBtn = document.getElementById("admin-login-btn");
    const loginError = document.getElementById("login-error");
    const scanMeBtn = document.getElementById("scan-me-nav-btn");

    // Wrapper for admin-only APIs: a 401 means the session expired or was revoked.
    async function adminFetch(url, options = {}) {
      const res = await fetch(url, { credentials: "same-origin", cache: "no-store", ...options });
      if (res.status === 401) {
        handleSessionLost();
        throw new Error("unauthorized");
      }
      return res;
    }

    function handleSessionLost() {
      if (dashboardSection.style.display !== "none") {
        showLogin({ kind: "session", key: "admin-session", title: "Session expired", message: "Your admin session has expired. Please log in again." });
      }
    }

    function loadDashboardData() {
      loadOverview();
      loadCustomerOffers();
      loadTop10();
    }

    function getSafeAdminNextUrl() {
      try {
        const nextVal = new URLSearchParams(window.location.search || "").get("next") || "";
        if (nextVal.startsWith("/admin/scanner")) return nextVal;
      } catch (_) {}
      return "";
    }

    async function checkAuth() {
      try {
        const res = await fetch("/api/admin/session", { credentials: "same-origin", cache: "no-store" });
        if (res.ok) {
          const nextUrl = getSafeAdminNextUrl();
          if (nextUrl) {
            window.location.href = nextUrl;
            return;
          }
          showDashboard();
          loadDashboardData();
        } else if (res.status === 503) {
          showLogin({ kind: "server", key: "admin-session-check", title: "Couldn't verify your session", message: "We couldn't check your admin session right now. Please refresh in a moment." });
        } else {
          showLogin();
        }
      } catch (_) {
        showLogin({ kind: "network", key: "admin-session-check", message: "We couldn't reach the server to check your admin session. Check your connection and refresh." });
      }
    }

    // Errors use the shared premium popup (popup.js); the inline login-error line is no longer used.
    function adminPopup(kind, overrides) {
      if (window.SoofiPopup) return window.SoofiPopup.error(kind, overrides);
      return Promise.resolve(null);
    }

    function showLogin(popup) {
      loginSection.style.display = "flex";
      dashboardSection.style.display = "none";
      logoutBtn.style.display = "none";
      if (scanMeBtn) scanMeBtn.style.display = "none";
      loginError.style.display = "none";
      if (popup) adminPopup(popup.kind, popup);
    }

    function showDashboard() {
      loginSection.style.display = "none";
      dashboardSection.style.display = "block";
      logoutBtn.style.display = "inline-flex";
      if (scanMeBtn) scanMeBtn.style.display = "inline-flex";
      loginError.style.display = "none";
    }

    async function submitLogin() {
      const password = passInput.value.trim();
      loginError.style.display = "none";
      if (!password) return;

      loginBtn.disabled = true;
      try {
        const res = await fetch("/api/admin/login", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password })
        });
        let data = null;
        try { data = await res.json(); } catch (_) {}
        if (res.ok && data && data.success) {
          passInput.value = "";
          const nextUrl = getSafeAdminNextUrl();
          if (nextUrl) {
            window.location.href = nextUrl;
            return;
          }
          showDashboard();
          loadDashboardData();
        } else if (res.status === 401) {
          adminPopup("session", { key: "admin-login", icon: "lock", tone: "danger", title: "Incorrect password", message: "That password isn't right. Please check it and try again." })
            .then(() => { passInput.select(); });
        } else if (res.status === 403) {
          adminPopup("session", { key: "admin-login", icon: "lock", tone: "danger", title: "Request blocked", message: (data && data.message) || "Cross-origin admin login is not allowed." });
        } else if (res.status === 503) {
          adminPopup("server", { key: "admin-login", title: "Admin sign-in unavailable", message: "Admin sign-in isn't available on the server right now. Please contact the site owner." });
        } else {
          adminPopup("server", { key: "admin-login", title: "Couldn't sign in", message: "Something went wrong while signing in. Please try again." });
        }
      } catch (_) {
        adminPopup("network", { key: "admin-login-network", message: "We couldn't reach the server. Check your connection and try again." });
      } finally {
        loginBtn.disabled = false;
      }
    }

    loginBtn.addEventListener("click", submitLogin);
    passInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submitLogin();
    });

    logoutBtn.addEventListener("click", async () => {
      logoutBtn.disabled = true;
      try {
        const res = await fetch("/api/admin/logout", { method: "POST", credentials: "same-origin" });
        if (!res.ok) throw new Error("logout failed");
        showLogin();
      } catch (_) {
        adminPopup("server", { key: "admin-logout", title: "Couldn't log out", message: "We couldn't log you out. Check your connection and try again." });
      } finally {
        logoutBtn.disabled = false;
      }
    });

    async function loadOverview() {
      try {
        const res = await adminFetch("/api/admin/analytics/overview");
        const data = await res.json();
        if (data.success && data.metrics) {
          const m = data.metrics;
          document.getElementById("metric-claims").textContent = (m.offersClaimed || 0).toLocaleString();
          document.getElementById("metric-players").textContent = (m.uniquePlayers || 0).toLocaleString();
          document.getElementById("metric-visits").textContent = (m.pageVisits || 0).toLocaleString();
          document.getElementById("metric-starts").textContent = (m.gamesStarted || 0).toLocaleString();
          document.getElementById("metric-completes").textContent = (m.gamesCompleted || 0).toLocaleString();
          document.getElementById("metric-replays").textContent = (m.replays || 0).toLocaleString();
          document.getElementById("metric-abandons").textContent = (m.abandoned || 0).toLocaleString();
          document.getElementById("metric-highscore").textContent = (m.highestScore || 0).toLocaleString();
          document.getElementById("metric-avgscore").textContent = "Avg Score: " + (m.averageScore || 0).toFixed(1);
        } else {
          showDashboardLoadError(null);
        }
      } catch (err) {
        if (err && err.message === "unauthorized") return;
        showDashboardLoadError(err);
      }
    }

    // One popup (deduplicated) when any dashboard data fails to load, with a Retry action.
    function showDashboardLoadError(err) {
      const offline = window.SoofiPopup && window.SoofiPopup.isNetworkError(err);
      adminPopup(offline ? "network" : "server", {
        key: "admin-load",
        title: offline ? "You're offline" : "Couldn't load dashboard data",
        message: offline
          ? "We couldn't reach the server. Check your connection and try again."
          : "Some dashboard data didn't load. Please try again in a moment.",
        actions: [
          { label: "Close", value: "close" },
          { label: "Retry", value: "retry", primary: true, onClick: () => loadDashboardData() }
        ]
      });
    }

    // Customer Offer Management. Customers are verified mobile numbers. The main list shows
    // unclaimed offers; a mobile search (run on the server) shows any matching customer,
    // including existing CLAIMED status. Claim goes to POST /api/admin/offers/claim.
    let customerOffers = [];
    let lastOfferData = null;
    let offerSearchTimer = null;
    let offerLoadSeq = 0;
    const claimsInFlight = new Set();

    function offerSearchDigits() {
      return document.getElementById("offer-search-input").value.replace(/\\D/g, "").slice(0, 15);
    }

    function renderCustomerOffers() {
      const tbody = document.getElementById("customer-offers-tbody");
      const searching = offerSearchDigits().length >= 3;
      if (customerOffers.length === 0) {
        const msg = searching ? "No verified customer found with this mobile number." : "No eligible customers yet.";
        tbody.innerHTML = \`<tr><td colspan="5" style="text-align: center; color: var(--text-muted);">\${msg}</td></tr>\`;
        return;
      }
      tbody.innerHTML = customerOffers.map((c) => {
        const cid = escapeHtml(c.customerId);
        const others = c.otherNames && c.otherNames.length ? \`<span class="offer-sub">Also played as \${escapeHtml(c.otherNames.join(", "))}</span>\` : "";
        const name = (c.name ? \`<strong>\${escapeHtml(c.name)}</strong>\` : '<span class="muted-value">Name not provided</span>') + others;
        const games = c.qualifyingGames > 1 ? \`<span class="offer-sub">\${c.qualifyingGames} games scored 100+</span>\` : "";
        const offerTitle = c.offer.highlight || c.offer.title || "-";
        const offerSub = c.offer.subtitle || c.offer.condition || c.offer.badge || "";
        const offer = \`<span class="offer-title-cell">\${escapeHtml(offerTitle)}</span><span class="offer-sub">\${escapeHtml(offerSub)}</span>\`;
        let statusCell;
        if (c.claimed) {
          const when = c.claimedAt ? new Date(c.claimedAt).toLocaleString() : "";
          statusCell = \`<span class="badge-event status-claimed">Claimed</span><span class="offer-sub">\${when ? "Claimed on " + escapeHtml(when) : "Already claimed"}</span>\`;
        } else {
          statusCell = \`<span class="badge-event status-unclaimed">Unclaimed</span><span class="offer-sub">\${c.unlockedInGame ? "Offer unlocked in game" : "Eligible"}</span>\`;
        }
        return \`<tr>
          <td style="white-space: nowrap;"><strong>\${escapeHtml(c.mobileNumber)}</strong></td>
          <td>\${name}</td>
          <td style="color:var(--gold-500); font-weight:800;">\${c.score}\${games}</td>
          <td>\${offer}</td>
          <td>\${statusCell}</td>
        </tr>\`;
      }).join("");
    }

    function renderOfferSummary(data) {
      lastOfferData = data;
      const t = data.totals || {};
      const counts = \`<strong>\${t.eligible || 0}</strong> eligible · <strong>\${t.claimed || 0}</strong> claimed · <strong>\${t.unclaimed || 0}</strong> unclaimed\`;
      document.getElementById("offer-summary").innerHTML = data.search
        ? \`Mobile search “\${escapeHtml(data.search)}” · \${customerOffers.length} found · Totals: \${counts}\`
        : \`Verified mobile customers with a score of \${data.minScore}+ · \${counts}\`;
    }

    async function loadCustomerOffers() {
      const tbody = document.getElementById("customer-offers-tbody");
      const digits = offerSearchDigits();
      const query = digits.length >= 3 ? "?mobile=" + encodeURIComponent(digits) : "";
      const seq = ++offerLoadSeq;
      try {
        const res = await adminFetch("/api/admin/offers/customers" + query);
        const data = await res.json();
        if (seq !== offerLoadSeq) return; // a newer search is in progress
        if (!res.ok || !data.success) throw new Error("load failed");
        customerOffers = data.customers || [];
        renderOfferSummary(data);
        renderCustomerOffers();
      } catch (err) {
        if (err && err.message === "unauthorized") return;
        if (seq !== offerLoadSeq) return;
        tbody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: var(--text-muted);">Customer offers unavailable right now.</td></tr>';
        showDashboardLoadError(err);
      }
    }

    // Friendly popup for a failed staff claim (by HTTP status; server text is not shown).
    function showClaimError(status) {
      if (status === "network") {
        return adminPopup("network", { key: "admin-claim", message: "The claim wasn't saved because the connection dropped. Check your internet and try again." });
      }
      if (status === 404) {
        return adminPopup("claim", { key: "admin-claim", title: "Customer not eligible", message: "This mobile number has no verified score of 100 or more, so the offer can't be claimed." });
      }
      if (status === 409) {
        return adminPopup("claim", { key: "admin-claim", title: "Please refresh", message: "This customer's offer was just updated elsewhere. Refresh the list and check the status." });
      }
      return adminPopup("server", { key: "admin-claim", title: "Claim not saved", message: "Something went wrong while saving the claim. Please try again." });
    }
    const confirmingClaims = new Set();

    async function claimCustomerOffer(customerId) {
      if (claimsInFlight.has(customerId)) return; // ignore double clicks
      const customer = customerOffers.find((c) => c.customerId === customerId);
      if (!customer || customer.claimed) return;
      const who = (customer.name ? customer.name + " · " : "") + customer.mobileNumber;
      if (confirmingClaims.has(customerId)) return;
      confirmingClaims.add(customerId);
      let confirmed = false;
      try {
        confirmed = window.SoofiPopup
          ? await window.SoofiPopup.confirm({
              key: "claim-confirm-" + customerId,
              icon: "gift",
              title: "Claim this offer?",
              message: "Check the customer's final offer screenshot first. This permanently marks the offer for " + who + " as CLAIMED.",
              confirmLabel: "Claim offer",
              cancelLabel: "Cancel"
            })
          : false;
      } finally {
        confirmingClaims.delete(customerId);
      }
      if (!confirmed) return;

      claimsInFlight.add(customerId);
      renderCustomerOffers();
      try {
        const res = await adminFetch("/api/admin/offers/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ customerId })
        });
        let data = null;
        try { data = await res.json(); } catch (_) {}
        claimsInFlight.delete(customerId);
        if (!res.ok || !data || !data.success) {
          renderCustomerOffers();
          showClaimError(res.status);
          return;
        }
        document.getElementById("offer-notice").textContent = data.alreadyClaimed
          ? \`\${customer.mobileNumber} was already claimed on \${new Date(data.claim.claimedAt).toLocaleString()}. No second claim was made.\`
          : \`Offer CLAIMED for \${who}.\`;
        // Keep the customer in place and show CLAIMED immediately (no reload, so the row does not
        // jump); move one customer from unclaimed to claimed in the counts.
        customer.claimed = true;
        customer.claimStatus = "claimed";
        customer.claimedAt = data.claim.claimedAt;
        if (lastOfferData && lastOfferData.totals) {
          lastOfferData.totals.claimed = (lastOfferData.totals.claimed || 0) + 1;
          lastOfferData.totals.unclaimed = Math.max(0, (lastOfferData.totals.unclaimed || 0) - 1);
          renderOfferSummary(lastOfferData);
        }
        renderCustomerOffers();
        loadOverview();
      } catch (err) {
        claimsInFlight.delete(customerId);
        if (err && err.message === "unauthorized") return;
        renderCustomerOffers();
        showClaimError("network");
      }
    }

    document.getElementById("offer-search-input").addEventListener("input", () => {
      document.getElementById("offer-notice").textContent = "";
      window.clearTimeout(offerSearchTimer);
      offerSearchTimer = window.setTimeout(loadCustomerOffers, 300);
    });

    async function loadTop10() {
      try {
        const res = await fetch("/api/leaderboard");
        const data = await res.json();
        const tbody = document.getElementById("top10-tbody");
        if (data.success && data.leaderboard && data.leaderboard.length > 0) {
          tbody.innerHTML = data.leaderboard.map((row, i) => {
            const rankBadge = i === 0 ? '<span class="badge-rank badge-rank-1">1</span>' :
                              i === 1 ? '<span class="badge-rank badge-rank-2">2</span>' :
                              i === 2 ? '<span class="badge-rank badge-rank-3">3</span>' :
                              \`<span class="badge-rank">\${i + 1}</span>\`;
            const dateStr = new Date(row.submitted_at).toLocaleString();
            return \`<tr>
              <td>\${rankBadge}</td>
              <td><strong>\${escapeHtml(row.display_name)}</strong> <small style="color:var(--text-muted); opacity:0.7;">(\${row.player_id.substring(0,8)}...)</small></td>
              <td style="color:var(--gold-500); font-weight:800;">\${row.score}</td>
              <td>\${row.food_caught}</td>
              <td>\${dateStr}</td>
            </tr>\`;
          }).join("");
        } else {
          tbody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: var(--text-muted);">No records found.</td></tr>';
        }
      } catch (err) {
        const tbody = document.getElementById("top10-tbody");
        if (tbody) tbody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: var(--text-muted);">Leaderboard unavailable right now.</td></tr>';
        showDashboardLoadError(err);
      }
    }

    function escapeHtml(str) {
      if (!str) return "";
      return String(str).replace(/[&<>"']/g, m => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
      }[m]));
    }

    checkAuth();
  </script>
</body>
</html>`;

  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(adminHtml);
}

// Serve Private Admin QR Scanner HTML (/admin/scanner)
function serveAdminScannerHtml(res) {
  const scannerHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>QR Scanner — MOZON Admin</title>
  <link rel="icon" type="image/png" href="/assets/images/branding/mozon_fav.png">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Work+Sans:wght@600;700;800&display=swap" rel="stylesheet">
  <style>
    :root {
      --stage-center: #6d0306;
      --stage-edge: #440103;
      --mozon-red: #5c0204;
      --gold-500: #F6ED08;
      --gold-600: #D4A82A;
      --cream-50: #FFFDF5;
      --brown-900: #5c0204;
      --text-muted: rgba(255, 253, 245, 0.74);
      --chip-line: rgba(212, 168, 42, 0.34);
      --border-gold: rgba(212, 168, 42, 0.48);
      --surface-card: #560204;
      --surface-inner: #3f0103;
      --danger: #ff8a80;
      --success: #5bd08f;
      --font-display: "Work Sans", sans-serif;
      --sans: "Inter", sans-serif;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: var(--sans);
      background: radial-gradient(circle at center, var(--stage-center) 0%, var(--stage-edge) 100%);
      color: var(--cream-50);
      min-height: 100vh;
      line-height: 1.5;
    }
    .container {
      max-width: 720px;
      margin: 0 auto;
      padding: clamp(16px, 3vw, 26px) clamp(14px, 3vw, 22px) 48px;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 14px;
      padding-bottom: 18px;
      border-bottom: 1px solid var(--border-gold);
      margin-bottom: 24px;
    }
    .header-left { display: flex; align-items: center; gap: 14px; min-width: 0; }
    .brand-logo { height: 42px; width: auto; flex-shrink: 0; }
    .title-wrap h1 {
      font-family: var(--font-display);
      font-size: clamp(19px, 3vw, 23px);
      font-weight: 800;
      color: var(--gold-500);
      letter-spacing: -0.02em;
    }
    .title-wrap p { font-size: 13px; color: var(--text-muted); }
    .header-actions { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      min-height: 40px;
      padding: 8px 16px;
      border-radius: 999px;
      font-family: var(--font-display);
      font-size: 13px;
      font-weight: 700;
      cursor: pointer;
      text-decoration: none;
      border: 1px solid var(--border-gold);
      background: var(--surface-card);
      color: var(--cream-50);
      transition: border-color 0.16s ease, background-color 0.16s ease;
    }
    .btn:hover { border-color: var(--gold-500); color: var(--gold-500); }
    .btn-primary {
      background: var(--gold-500);
      color: var(--brown-900);
      border-color: rgba(212, 168, 42, 0.75);
    }
    .btn-primary:hover { background: #fff238; color: var(--brown-900); }
    .scanner-card {
      background: var(--surface-card);
      border: 1px solid var(--border-gold);
      border-top: 5px solid var(--gold-600);
      border-radius: 22px;
      padding: clamp(18px, 4vw, 28px);
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
    }
    .scanner-card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
      margin-bottom: 14px;
    }
    .scanner-title {
      font-family: var(--font-display);
      font-size: 20px;
      font-weight: 700;
      color: var(--gold-500);
    }
    .selected-customer-banner {
      padding: 10px 14px;
      border-radius: 12px;
      background: var(--surface-inner);
      border: 1px solid var(--border-gold);
      font-size: 13px;
      color: var(--cream-50);
      margin-bottom: 14px;
    }
    .selected-customer-banner[hidden] { display: none; }
    .selected-customer-banner strong { color: var(--gold-500); }
    .qr-camera-box {
      position: relative;
      width: 100%;
      max-width: 460px;
      margin: 0 auto 14px;
      aspect-ratio: 4 / 3;
      border-radius: 14px;
      overflow: hidden;
      background: #1a0002;
      border: 1px solid var(--border-gold);
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .qr-camera-box[hidden] { display: none; }
    #qr-video { width: 100%; height: 100%; object-fit: cover; display: block; }
    .qr-reticle {
      position: absolute;
      width: 58%;
      aspect-ratio: 1 / 1;
      border: 2px solid rgba(246, 237, 8, 0.8);
      border-radius: 14px;
      box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.28);
      pointer-events: none;
    }
    .qr-scanner-status {
      font-size: 13px;
      line-height: 1.45;
      padding: 10px 14px;
      border-radius: 10px;
      background: var(--surface-inner);
      border: 1px solid var(--chip-line);
      color: var(--text-muted);
      margin-bottom: 14px;
    }
    .qr-scanner-status.is-error { color: var(--danger); border-color: rgba(255, 138, 128, 0.45); }
    .qr-scanner-status.is-success { color: var(--success); border-color: rgba(91, 208, 143, 0.45); }
    .qr-preview-card {
      padding: 16px;
      border-radius: 14px;
      background: var(--surface-inner);
      border: 1px solid var(--border-gold);
      margin-bottom: 14px;
    }
    .qr-preview-card[hidden] { display: none; }
    .qr-preview-heading {
      font-family: var(--font-display);
      font-size: 13px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--gold-500);
      margin-bottom: 8px;
    }
    .qr-preview-row {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 10px;
      padding: 6px 0;
      font-size: 13px;
      border-bottom: 1px solid rgba(212, 168, 42, 0.14);
    }
    .qr-preview-row:last-of-type { border-bottom: none; }
    .qr-preview-label { color: var(--text-muted); font-weight: 600; }
    .qr-preview-val { color: var(--cream-50); font-weight: 700; text-align: right; }
    .qr-preview-offer { color: var(--gold-500); font-size: 14.5px; }
    .scanner-actions {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
    }
    .scanner-auth-card {
      max-width: 420px;
      margin: 12px auto 0;
      padding: 26px clamp(18px, 4vw, 28px);
      border-radius: 22px;
      background: var(--surface-card);
      border: 1px solid var(--border-gold);
      border-top: 5px solid var(--gold-600);
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
      text-align: center;
    }
    .scanner-auth-card[hidden], #scanner-live-section[hidden] { display: none; }
    .scanner-auth-card h2 {
      font-family: var(--font-display);
      font-size: 21px;
      font-weight: 700;
      color: var(--gold-500);
      margin-bottom: 18px;
    }
    .scanner-auth-card p {
      font-size: 13px;
      color: var(--text-muted);
      margin-bottom: 18px;
      line-height: 1.5;
    }
    .scanner-pass-input {
      width: 100%;
      min-height: 46px;
      padding: 11px 14px;
      border-radius: 12px;
      background: var(--surface-inner);
      border: 1px solid var(--border-gold);
      font-family: var(--sans);
      font-size: 14px;
      color: var(--cream-50);
      outline: none;
      margin-bottom: 14px;
    }
    .scanner-pass-input:focus {
      border-color: var(--gold-500);
      box-shadow: 0 0 0 3px rgba(246, 237, 8, 0.2);
    }
    .scanner-unlock-btn {
      width: 100%;
      min-height: 46px;
      border-radius: 999px;
      background: var(--gold-500);
      color: var(--brown-900);
      border: 1px solid rgba(212, 168, 42, 0.75);
      font-family: var(--font-display);
      font-weight: 700;
      font-size: 13.5px;
      letter-spacing: 0.08em;
      cursor: pointer;
    }
    .scanner-unlock-btn:hover { background: #fff238; }
    .scanner-auth-error {
      color: var(--danger);
      font-size: 12.5px;
      margin-top: 10px;
      min-height: 18px;
    }
    .admin-footer {
      margin-top: 28px;
      text-align: center;
      font-size: 11.5px;
      letter-spacing: 0.12em;
      color: var(--text-muted);
    }
    [data-popup-key="qr-redeem-confirm"] .sm-popup {
      background: var(--surface-card);
      color: var(--cream-50);
      padding: 32px clamp(20px, 5vw, 32px);
      border-radius: 22px;
      max-width: 410px;
      width: 100%;
      text-align: center;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
      border: 1px solid var(--border-gold);
      border-top: 5px solid var(--gold-600);
    }
    [data-popup-key="qr-redeem-confirm"] .sm-popup-icon {
      background: rgba(246, 237, 8, 0.12);
      color: var(--gold-500);
      border: 1px solid var(--border-gold);
    }
    [data-popup-key="qr-redeem-confirm"] .sm-popup-title {
      font-family: var(--font-display);
      font-size: 22px;
      font-weight: 700;
      color: var(--gold-500);
      margin-bottom: 10px;
    }
    [data-popup-key="qr-redeem-confirm"] .sm-popup-message {
      font-family: var(--sans);
      font-size: 13.5px;
      color: var(--cream-50);
      line-height: 1.55;
      white-space: pre-line;
      margin-bottom: 22px;
    }
    [data-popup-key="qr-redeem-confirm"] .sm-popup-actions { gap: 10px; }
    [data-popup-key="qr-redeem-confirm"] .sm-popup-btn.is-primary {
      background: var(--gold-500);
      color: var(--brown-900);
      border: 1px solid rgba(212, 168, 42, 0.75);
      box-shadow: none;
      outline: none;
      border-radius: 999px;
      font-family: var(--font-display);
      font-weight: 700;
      font-size: 13.5px;
      letter-spacing: 0.08em;
      min-height: 46px;
    }
    [data-popup-key="qr-redeem-confirm"] .sm-popup-btn.is-primary:hover {
      background: #fff238;
      box-shadow: none;
    }
    [data-popup-key="qr-redeem-confirm"] .sm-popup-btn.is-primary:focus-visible {
      outline: 2px solid var(--gold-500);
      outline-offset: 2px;
      box-shadow: none;
    }
    [data-popup-key="qr-redeem-confirm"] .sm-popup-btn.is-secondary {
      background: var(--surface-inner);
      color: var(--cream-50);
      border: 1px solid var(--border-gold);
      border-radius: 999px;
      font-family: var(--font-display);
      font-weight: 700;
      font-size: 13px;
      letter-spacing: 0.08em;
      min-height: 46px;
    }
    [data-popup-key="qr-redeem-confirm"] .sm-popup-btn.is-secondary:hover { border-color: var(--gold-500); }
    [data-popup-key="qr-redeem-confirm"] .sm-popup-close { color: var(--text-muted); }
  </style>
</head>
<body>
  <div class="container">
    <header class="header">
      <div class="header-left">
        <img src="/assets/images/branding/mozon_logo_wh.png" alt="MOZON Logo" class="brand-logo">
        <div class="title-wrap">
          <h1>MOZON QR Scanner</h1>
          <p>Bucket Catch The Broast · Offer Redemption</p>
        </div>
      </div>
      <div class="header-actions">
        <a href="/admin/game-analytics" class="btn">Go to Dashboard</a>
      </div>
    </header>

    <section id="scanner-auth-card" class="scanner-auth-card" hidden>
      <h2>Admin Sign In</h2>
      <input type="password" id="scanner-pass-input" class="scanner-pass-input" placeholder="Enter admin password..." autocomplete="current-password">
      <button type="button" id="scanner-unlock-btn" class="scanner-unlock-btn">ACCESS SCANNER</button>
      <div id="scanner-auth-error" class="scanner-auth-error" role="alert"></div>
    </section>

    <main id="scanner-live-section" class="scanner-card" hidden>
      <div class="scanner-card-header">
        <h2 class="scanner-title" id="qr-scanner-title">Scan Customer Offer QR</h2>
      </div>
      <div id="selected-customer-banner" class="selected-customer-banner" hidden></div>
      <div class="qr-camera-box" id="qr-camera-box">
        <video id="qr-video" playsinline muted autoplay></video>
        <div class="qr-reticle" aria-hidden="true"></div>
      </div>
      <div class="qr-scanner-status" id="qr-scanner-status" role="status" aria-live="polite">Initializing camera and Honeywell USB QR scanner…</div>
      <div id="qr-preview-card" class="qr-preview-card" hidden>
        <div class="qr-preview-heading">Customer &amp; Offer Details</div>
        <div class="qr-preview-row"><span class="qr-preview-label">Customer</span><span class="qr-preview-val" id="preview-customer-name">-</span></div>
        <div class="qr-preview-row"><span class="qr-preview-label">Mobile</span><span class="qr-preview-val" id="preview-customer-mobile">-</span></div>
        <div class="qr-preview-row"><span class="qr-preview-label">Offer</span><span class="qr-preview-val qr-preview-offer" id="preview-offer-title">-</span></div>
        <div class="qr-preview-row"><span class="qr-preview-label">Status</span><span class="qr-preview-val" id="preview-claim-status">-</span></div>
        <div class="qr-preview-row"><span class="qr-preview-label">Date</span><span class="qr-preview-val" id="preview-claim-date">-</span></div>
      </div>
      <div class="scanner-actions">
        <button type="button" id="restart-scanner-btn" class="btn btn-primary">Restart Camera</button>
        <a href="/admin/game-analytics" class="btn">Return to Customer List</a>
      </div>
    </main>

    <footer class="admin-footer">
      MOZON · GROUP OF RESTAURANTS · BUCKET CATCH THE BROAST
    </footer>
  </div>

  <script src="/popup.js"></script>
  <script>
    const qrCameraBox = document.getElementById("qr-camera-box");
    const qrVideo = document.getElementById("qr-video");
    const qrScannerStatus = document.getElementById("qr-scanner-status");
    const qrScannerTitle = document.getElementById("qr-scanner-title");
    const selectedCustomerBanner = document.getElementById("selected-customer-banner");
    const qrPreviewCard = document.getElementById("qr-preview-card");
    const previewCustomerName = document.getElementById("preview-customer-name");
    const previewCustomerMobile = document.getElementById("preview-customer-mobile");
    const previewOfferTitle = document.getElementById("preview-offer-title");
    const previewClaimStatus = document.getElementById("preview-claim-status");
    const previewClaimDate = document.getElementById("preview-claim-date");
    const restartScannerBtn = document.getElementById("restart-scanner-btn");
    const scannerAuthCard = document.getElementById("scanner-auth-card");
    const scannerLiveSection = document.getElementById("scanner-live-section");
    const scannerPassInput = document.getElementById("scanner-pass-input");
    const scannerUnlockBtn = document.getElementById("scanner-unlock-btn");
    const scannerAuthError = document.getElementById("scanner-auth-error");
    let scannerAuthorized = false;

    const urlParams = new URLSearchParams(window.location.search || "");
    const paramCustomerId = urlParams.get("customerId");
    const paramClaimId = urlParams.get("claimId");
    const selectedQrCustomer = paramCustomerId
      ? {
          customerId: /^\\d+$/.test(paramCustomerId) ? Number(paramCustomerId) : paramCustomerId,
          claimId: paramClaimId ? (/^\\d+$/.test(paramClaimId) ? Number(paramClaimId) : paramClaimId) : null
        }
      : null;

    let qrMediaStream = null;
    let qrScanLoopTimer = null;
    let qrBarcodeDetector = null;
    let qrScanInFlight = false;
    let lastScannedQrToken = "";
    let isRedeemingQr = false;
    let usbScanBuffer = "";
    let usbScanLastKeyTime = 0;
    let usbScanTimer = null;
    const USB_SCAN_MAX_INTERVAL_MS = 120;
    const USB_SCAN_IDLE_RESET_MS = 180;
    const USB_SCAN_MIN_LENGTH = 20;

    function resetUsbScannerBuffer() {
      usbScanBuffer = "";
      usbScanLastKeyTime = 0;
      if (usbScanTimer) {
        clearTimeout(usbScanTimer);
        usbScanTimer = null;
      }
    }

    function setQrStatus(message, tone = "") {
      if (!qrScannerStatus) return;
      qrScannerStatus.textContent = message;
      qrScannerStatus.className = "qr-scanner-status" + (tone ? " is-" + tone : "");
    }

    async function adminFetch(url, options = {}) {
      const res = await fetch(url, { ...options, credentials: "same-origin" });
      if (res.status === 401) {
        stopQrCamera();
        showScannerAuth("Admin sign-in required. Enter your admin password to continue.");
        throw new Error("unauthorized");
      }
      return res;
    }

    function showScannerAuth(errorMsg = "") {
      scannerAuthorized = false;
      stopQrCamera();
      resetUsbScannerBuffer();
      if (scannerLiveSection) scannerLiveSection.hidden = true;
      if (scannerAuthCard) scannerAuthCard.hidden = false;
      if (scannerAuthError) scannerAuthError.textContent = errorMsg || "";
    }

    function showScannerLive() {
      scannerAuthorized = true;
      if (scannerAuthCard) scannerAuthCard.hidden = true;
      if (scannerAuthError) scannerAuthError.textContent = "";
      if (scannerLiveSection) scannerLiveSection.hidden = false;
    }

    function stopQrCamera() {
      if (qrScanLoopTimer) {
        window.clearTimeout(qrScanLoopTimer);
        qrScanLoopTimer = null;
      }
      if (qrVideo) {
        try { qrVideo.pause(); } catch (_) {}
        qrVideo.srcObject = null;
      }
      if (qrMediaStream) {
        try {
          qrMediaStream.getTracks().forEach((track) => track.stop());
        } catch (_) {}
        qrMediaStream = null;
      }
    }

    function renderQrPreviewDetails(claim) {
      if (!qrPreviewCard || !claim) return;
      const customerName = claim.customerName || "Customer";
      const offerTitle = claim.offerTitle || (claim.offer && (claim.offer.highlight || claim.offer.title)) || "-";
      const statusText = claim.claimStatus === "claimed" ? "CLAIMED" : "UNCLAIMED";
      const rawDate = claim.redeemedAt || claim.claimedAt || claim.createdAt;
      const dateStr = rawDate ? new Date(rawDate).toLocaleString() : "-";
      if (previewCustomerName) previewCustomerName.textContent = customerName;
      if (previewCustomerMobile) previewCustomerMobile.textContent = claim.mobileNumber || "-";
      if (previewOfferTitle) previewOfferTitle.textContent = offerTitle;
      if (previewClaimStatus) previewClaimStatus.textContent = statusText;
      if (previewClaimDate) previewClaimDate.textContent = dateStr;
      qrPreviewCard.hidden = false;
    }

    function hideQrPreviewDetails() {
      if (qrPreviewCard) qrPreviewCard.hidden = true;
    }

    function formatQrClaimDetails(c, statusLabel) {
      const customerName = c.customerName || "Customer";
      const offerTitle = c.offerTitle || (c.offer && (c.offer.highlight || c.offer.title)) || "-";
      return "Customer: " + customerName + "\\nOffer: " + offerTitle + "\\nStatus: " + statusLabel;
    }

    function showQrAlreadyRedeemedPopup(claim) {
      const msg = claim
        ? formatQrClaimDetails(claim, "ALREADY REDEEMED")
        : "This offer has already been redeemed.";
      if (window.SoofiPopup) {
        return window.SoofiPopup.show({
          type: "info",
          icon: "lock",
          tone: "danger",
          key: "qr-already-redeemed",
          title: "ALREADY REDEEMED",
          message: msg,
          dismissible: true,
          actions: [{ label: "Close", value: "close", primary: true }]
        });
      }
      return Promise.resolve(null);
    }

    function showQrSuccessPopup(claim) {
      const msg = formatQrClaimDetails(claim, "CLAIMED");
      if (window.SoofiPopup) {
        return window.SoofiPopup.show({
          type: "info",
          icon: "success",
          tone: "success",
          key: "qr-redeem-success",
          title: "OFFER SUCCESSFULLY REDEEMED",
          message: msg,
          dismissible: true,
          actions: [{ label: "Done", value: "done", primary: true }]
        });
      }
      return Promise.resolve(null);
    }

    async function confirmAndRedeemQrToken(cleanToken, previewClaim) {
      if (!cleanToken || isRedeemingQr) return;
      const customerName = previewClaim.customerName || "Customer";
      const offerTitle = previewClaim.offerTitle || (previewClaim.offer && (previewClaim.offer.highlight || previewClaim.offer.title)) || "Offer";
      const confirmed = window.SoofiPopup
        ? await window.SoofiPopup.confirm({
            key: "qr-redeem-confirm",
            icon: "gift",
            title: "Confirm Offer Redemption",
            message: "Customer: " + customerName + "\\nOffer: " + offerTitle + "\\n\\nAre you sure you want to mark this offer as claimed?",
            confirmLabel: "CONFIRM REDEMPTION",
            cancelLabel: "CANCEL"
          })
        : window.confirm("Confirm redemption for " + customerName + " (" + offerTitle + ")?");
      if (!confirmed) {
        setQrStatus("Redemption cancelled. Click Restart Camera or scan again with your USB scanner.");
        return;
      }

      isRedeemingQr = true;
      setQrStatus("Redeeming offer…");
      try {
        const res = await adminFetch("/api/admin/offers/qr/redeem", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            qrToken: cleanToken,
            ...(selectedQrCustomer ? {
              expectedCustomerId: selectedQrCustomer.customerId,
              ...(selectedQrCustomer.claimId ? { expectedClaimId: selectedQrCustomer.claimId } : {})
            } : {})
          })
        });
        let data = null;
        try { data = await res.json(); } catch (_) {}
        if (!res.ok || !data || !data.success || !data.claim) {
          setQrStatus((data && data.message) || "Redemption failed. Please try again.", "error");
          return;
        }
        renderQrPreviewDetails(data.claim);
        if (data.alreadyRedeemed) {
          setQrStatus("This offer has already been redeemed.", "error");
          await showQrAlreadyRedeemedPopup(data.claim);
        } else {
          setQrStatus("Offer successfully redeemed!", "success");
          await showQrSuccessPopup(data.claim);
          hideQrPreviewDetails();
        }
      } catch (err) {
        if (err && err.message === "unauthorized") return;
        setQrStatus("Network error while redeeming offer. Please try again.", "error");
      } finally {
        isRedeemingQr = false;
      }
    }

    async function previewQrToken(token) {
      const cleanToken = String(token || "").trim();
      if (!cleanToken || qrScanInFlight) return;
      qrScanInFlight = true;
      lastScannedQrToken = cleanToken;
      stopQrCamera();
      resetUsbScannerBuffer();
      setQrStatus("Verifying QR code with server…");

      try {
        const res = await adminFetch("/api/admin/offers/qr/preview", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            qrToken: cleanToken,
            ...(selectedQrCustomer ? {
              expectedCustomerId: selectedQrCustomer.customerId,
              ...(selectedQrCustomer.claimId ? { expectedClaimId: selectedQrCustomer.claimId } : {})
            } : {})
          })
        });
        let data = null;
        try { data = await res.json(); } catch (_) {}
        if (!res.ok || !data || !data.success || !data.claim) {
          setQrStatus((data && data.message) || "Invalid or unrecognized QR code.", "error");
          return;
        }
        renderQrPreviewDetails(data.claim);
        if (selectedQrCustomer && data.claim.customerId && data.claim.customerId !== selectedQrCustomer.customerId) {
          setQrStatus("This QR code belongs to a different customer.", "error");
          return;
        }
        if (selectedQrCustomer && selectedQrCustomer.claimId && data.claim.claimId !== selectedQrCustomer.claimId) {
          setQrStatus("This QR code does not belong to the selected customer offer.", "error");
          return;
        }
        if (data.alreadyRedeemed || data.claim.claimStatus === "claimed") {
          setQrStatus("This offer has already been redeemed.", "error");
          await showQrAlreadyRedeemedPopup(data.claim);
          return;
        }
        setQrStatus("Customer & offer verified. Confirm redemption below.");
        await confirmAndRedeemQrToken(cleanToken, data.claim);
      } catch (err) {
        if (err && err.message === "unauthorized") return;
        setQrStatus("Network error while verifying QR code. Please try again.", "error");
      } finally {
        qrScanInFlight = false;
      }
    }

    async function startQrCamera() {
      stopQrCamera();
      lastScannedQrToken = "";
      if (window.isSecureContext === false) {
        if (qrCameraBox) qrCameraBox.hidden = true;
        setQrStatus("Camera scanning requires a secure HTTPS connection. Open this page using its HTTPS address, or use a wired USB QR scanner.");
        return;
      }
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
        if (qrCameraBox) qrCameraBox.hidden = true;
        setQrStatus("Camera access is not supported in this browser. Ready for wired USB QR scanner.");
        return;
      }
      if (typeof window.BarcodeDetector !== "function") {
        if (qrCameraBox) qrCameraBox.hidden = true;
        setQrStatus("Camera QR detection is unavailable in this browser. Ready for wired USB QR scanner.");
        return;
      }
      try {
        qrBarcodeDetector = qrBarcodeDetector || new window.BarcodeDetector({ formats: ["qr_code"] });
      } catch (_) {
        if (qrCameraBox) qrCameraBox.hidden = true;
        setQrStatus("Camera QR detector could not be initialized. Ready for wired USB QR scanner.");
        return;
      }

      if (qrCameraBox) qrCameraBox.hidden = false;
      setQrStatus("Requesting camera access… (or scan with a wired USB QR scanner)");
      try {
        qrMediaStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false
        });
        qrVideo.srcObject = qrMediaStream;
        await qrVideo.play();
        setQrStatus("Point the camera at the customer's offer QR code, or scan with a wired USB QR scanner.");

        const tick = async () => {
          if (!qrMediaStream) return;
          if (!qrScanInFlight && qrVideo.readyState >= 2) {
            try {
              const codes = await qrBarcodeDetector.detect(qrVideo);
              if (codes && codes.length > 0 && codes[0].rawValue) {
                const raw = String(codes[0].rawValue).trim();
                if (raw && raw !== lastScannedQrToken) {
                  await previewQrToken(raw);
                  return;
                }
              }
            } catch (_) {}
          }
          qrScanLoopTimer = window.setTimeout(tick, 180);
        };
        qrScanLoopTimer = window.setTimeout(tick, 180);
      } catch (err) {
        stopQrCamera();
        if (qrCameraBox) qrCameraBox.hidden = true;
        const errName = err && err.name ? err.name : "";
        if (errName === "SecurityError" || window.isSecureContext === false) {
          setQrStatus("Camera scanning requires a secure HTTPS connection. Open this page using its HTTPS address, or use a wired USB QR scanner.");
        } else if (errName === "NotAllowedError" || errName === "PermissionDeniedError") {
          setQrStatus("Camera permission was denied. Allow camera access or use a wired USB QR scanner.");
        } else if (errName === "NotFoundError" || errName === "DevicesNotFoundError" || errName === "OverconstrainedError") {
          setQrStatus("No camera was found on this device. Ready for wired USB QR scanner.");
        } else {
          setQrStatus("Could not initialize the camera. Ready for wired USB QR scanner.");
        }
      }
    }

    function handleUsbScannerKeydown(e) {
      if (!scannerAuthorized) return;
      if (qrScanInFlight || isRedeemingQr) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const activeTag = document.activeElement && document.activeElement.tagName ? document.activeElement.tagName.toUpperCase() : "";
      if (activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT") return;

      if (e.key === "Enter" || e.key === "NumpadEnter") {
        const candidate = usbScanBuffer.trim();
        const now = Date.now();
        const withinSpeedWindow = usbScanLastKeyTime > 0 && (now - usbScanLastKeyTime) <= USB_SCAN_MAX_INTERVAL_MS;
        resetUsbScannerBuffer();
        if (candidate.length >= USB_SCAN_MIN_LENGTH && withinSpeedWindow) {
          e.preventDefault();
          if (candidate !== lastScannedQrToken) {
            previewQrToken(candidate);
          }
        }
        return;
      }

      if (e.key === "Shift" || e.key === "CapsLock" || e.key === "Dead") return;

      if (e.key && e.key.length === 1) {
        const now = Date.now();
        if (usbScanLastKeyTime > 0 && (now - usbScanLastKeyTime) > USB_SCAN_MAX_INTERVAL_MS) {
          usbScanBuffer = "";
        }
        usbScanBuffer += e.key;
        usbScanLastKeyTime = now;
        if (usbScanTimer) clearTimeout(usbScanTimer);
        usbScanTimer = window.setTimeout(resetUsbScannerBuffer, USB_SCAN_IDLE_RESET_MS);
      } else {
        resetUsbScannerBuffer();
      }
    }

    async function loadSelectedCustomerContext(hasAdminSession = false) {
      if (!selectedQrCustomer || !selectedCustomerBanner) return;
      selectedCustomerBanner.hidden = false;
      selectedCustomerBanner.innerHTML = "<strong>Selected Customer:</strong> ID #" + String(selectedQrCustomer.customerId) + (selectedQrCustomer.claimId ? " · Claim #" + String(selectedQrCustomer.claimId) : "");
      if (!hasAdminSession) return;
      try {
        const res = await fetch("/api/admin/offers/customers", { credentials: "same-origin" });
        const data = await res.json();
        if (!res.ok || !data.success || !Array.isArray(data.customers)) return;
        const match = data.customers.find((c) => c.customerId === selectedQrCustomer.customerId);
        if (!match) return;
        const label = (match.name ? match.name + " · " : "") + (match.mobileNumber || "");
        const offerTitle = match.offer && (match.offer.highlight || match.offer.title) ? " · " + (match.offer.highlight || match.offer.title) : "";
        if (qrScannerTitle) qrScannerTitle.textContent = "Scan QR · " + (match.name || match.mobileNumber || "Customer");
        selectedCustomerBanner.innerHTML = "";
        const strong = document.createElement("strong");
        strong.textContent = "Selected Customer: ";
        selectedCustomerBanner.appendChild(strong);
        selectedCustomerBanner.appendChild(document.createTextNode(label + offerTitle));
      } catch (_) {}
    }

    async function unlockScanner() {
      const password = scannerPassInput ? scannerPassInput.value.trim() : "";
      if (!password) {
        if (scannerAuthError) scannerAuthError.textContent = "Please enter the admin password.";
        return;
      }
      if (scannerUnlockBtn) scannerUnlockBtn.disabled = true;
      if (scannerAuthError) scannerAuthError.textContent = "";
      try {
        const res = await fetch("/api/admin/login", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password })
        });
        let data = null;
        try { data = await res.json(); } catch (_) {}
        if (res.ok && data && data.success) {
          if (scannerPassInput) scannerPassInput.value = "";
          showScannerLive();
          loadSelectedCustomerContext(true);
          startQrCamera();
        } else {
          if (scannerAuthError) scannerAuthError.textContent = (data && data.message) || "Invalid admin password.";
        }
      } catch (_) {
        if (scannerAuthError) scannerAuthError.textContent = "Network error. Please try again.";
      } finally {
        if (scannerUnlockBtn) scannerUnlockBtn.disabled = false;
      }
    }

    async function initScannerSession() {
      try {
        const res = await fetch("/api/scanner/session", { credentials: "same-origin" });
        const data = await res.json();
        if (res.ok && data && data.authorized) {
          showScannerLive();
          loadSelectedCustomerContext(Boolean(data.adminAuthorized));
          startQrCamera();
          return;
        }
      } catch (_) {}
      showScannerAuth("");
    }

    if (scannerUnlockBtn) scannerUnlockBtn.addEventListener("click", unlockScanner);
    if (scannerPassInput) {
      scannerPassInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") unlockScanner();
      });
    }
    if (restartScannerBtn) {
      restartScannerBtn.addEventListener("click", () => {
        resetUsbScannerBuffer();
        hideQrPreviewDetails();
        startQrCamera();
      });
    }
    window.addEventListener("keydown", handleUsbScannerKeydown);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && qrMediaStream) stopQrCamera();
    });
    window.addEventListener("pagehide", stopQrCamera);

    initScannerSession();
  </script>
</body>
</html>`;

  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(scannerHtml);
}

// Main HTTP Request Handler
async function handleRequest(req, res) {
  await dbReadyPromise;
  const parsedUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = parsedUrl.pathname;
  const method = req.method.toUpperCase();

  // CORS Preflight
  if (method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization"
    });
    res.end();
    return;
  }

  // MSG91 verified-token exchange and persistent player cookie sessions.
async function getPlayerAssignedReward(playerId) {
  if (!playerId) return null;
  try {
    const rewardRow = await db.queryOne(`
      SELECT l.assigned_offer_id, l.game_session_id, l.score,
             oc.claim_id, oc.full_name, oc.verified_score,
             oc.offer_id, oc.offer_title, oc.offer_badge, oc.offer_message,
             oc.offer_condition, oc.discount_percent, oc.min_order_value,
             oc.claim_status, oc.created_at
      FROM leaderboard l
      LEFT JOIN offer_claims oc ON oc.game_session_id = l.game_session_id
      WHERE l.player_id = $1 AND l.assigned_offer_id IS NOT NULL
      ORDER BY l.submitted_at DESC, l.id DESC
      LIMIT 1
    `, [playerId]);
    const offer = rewardRow && rewardRow.assigned_offer_id ? getOfferById(rewardRow.assigned_offer_id) : null;
    if (!offer) return null;
    const latestClaim = rewardRow.claim_id ? {
      claimId: rewardRow.claim_id,
      gameSessionId: rewardRow.game_session_id,
      qrToken: issueClaimQrToken(rewardRow.claim_id, rewardRow.game_session_id),
      fullName: rewardRow.full_name,
      verifiedScore: rewardRow.verified_score,
      offer: buildOfferPayload(rewardRow),
      claimStatus: rewardRow.claim_status,
      createdAt: rewardRow.created_at
    } : null;
    return {
      id: offer.id,
      title: offer.title,
      badge: offer.badge,
      highlight: offer.highlight,
      subtitle: offer.subtitle,
      message: offer.message,
      condition: offer.condition || "",
      discountPercent: offer.discountPercent,
      minOrderValue: offer.minOrderValue,
      gameSessionId: rewardRow.game_session_id || null,
      verifiedScore: Number(rewardRow.score) || 100,
      claimStatus: rewardRow.claim_status || null,
      latestClaim
    };
  } catch (_) {
    return null;
  }
}

  if (pathname === "/api/auth/msg91" && method === "POST") {
    if (!isSameOriginRequest(req)) {
      return sendJson(res, 403, { success: false, message: "Request origin rejected." });
    }
    if (!allowAttempt(otpAttemptMap, clientKey(req), OTP_ATTEMPT_LIMIT, OTP_ATTEMPT_WINDOW_MS)) {
      return sendJson(res, 429, { success: false, message: "Too many attempts. Please wait a few minutes and try again." });
    }
    const authkey = process.env.MSG91_AUTH_KEY || process.env.MSG91_AUTHKEY;
    if (!authkey) {
      // Name only, never a value: makes a missing deployment variable visible in function logs.
      console.error("MSG91 sign-in unavailable: the MSG91_AUTHKEY environment variable is not set on this deployment.");
      return sendJson(res, 503, { success: false, message: "Phone verification is temporarily unavailable." });
    }
    let body;
    try {
      body = await parseJsonBody(req);
    } catch (_) {
      return sendJson(res, 400, { success: false, message: "Invalid authentication request." });
    }
    const accessToken = typeof body.accessToken === "string" ? body.accessToken : "";
    const requestedMobile = normalizeIndianMobile(body.mobileNumber);
    if (!accessToken || accessToken.length > 4096 || !requestedMobile) {
      return sendJson(res, 400, { success: false, message: "Invalid authentication request." });
    }

    if (isUsedAccessToken(accessToken)) {
      return sendJson(res, 401, { success: false, message: "This code has already been used. Please request a new OTP." });
    }

    let upstream;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      try {
        upstream = await fetch("https://control.msg91.com/api/v5/widget/verifyAccessToken", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ authkey, "access-token": accessToken }),
          signal: controller.signal
        });
      } finally {
        clearTimeout(timeout);
      }
    } catch (_) {
      return sendJson(res, 502, { success: false, message: "Phone verification could not be completed." });
    }

    let verification;
    try {
      verification = await upstream.json();
    } catch (_) {
      return sendJson(res, 502, { success: false, message: "Phone verification could not be completed." });
    }
    if (!upstream.ok || !verification || verification.type !== "success") {
      return sendJson(res, 401, { success: false, message: "That OTP is invalid or has expired. Please check the code or request a new one." });
    }

    const verifiedMobile = normalizeIndianMobile(extractMsg91VerifiedMobile(verification));
    if (!verifiedMobile) {
      console.error(`MSG91 verification succeeded but no verified mobile was found (payload shape: ${describeMsg91PayloadShape(verification)}).`);
      return sendJson(res, 503, {
        success: false,
        code: "verified_identifier_contract_unconfirmed",
        message: "Phone verification is temporarily unavailable."
      });
    }
    if (verifiedMobile !== requestedMobile) {
      return sendJson(res, 401, { success: false, message: "Verified phone number did not match the OTP request." });
    }
    markAccessTokenUsed(accessToken);

    try {
      const rawSessionToken = crypto.randomBytes(32).toString("base64url");
      const sessionTokenHash = crypto.createHash("sha256").update(rawSessionToken).digest("hex");
      const now = new Date();
      const expiresAt = new Date(now.getTime() + PLAYER_SESSION_TTL_MS);
      const session = await db.transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [verifiedMobile]);
        const previousIdentity = await tx.queryOne(
          "SELECT player_id FROM player_sessions WHERE mobile_number = $1 ORDER BY created_at DESC LIMIT 1",
          [verifiedMobile]
        );
        const playerId = previousIdentity ? previousIdentity.player_id : crypto.randomUUID();
        await tx.query(
          "INSERT INTO player_sessions (session_token_hash, player_id, mobile_number, created_at, expires_at, revoked_at) VALUES ($1, $2, $3, $4, $5, NULL)",
          [sessionTokenHash, playerId, verifiedMobile, now.toISOString(), expiresAt.toISOString()]
        );
        return { playerId };
      });
      const assignedReward = await getPlayerAssignedReward(session.playerId);
      return sendJson(res, 200, { success: true, playerId: session.playerId, assignedReward, expiresAt: expiresAt.toISOString() }, {
        "Set-Cookie": playerSessionCookie(rawSessionToken, Math.floor(PLAYER_SESSION_TTL_MS / 1000), req),
        "Cache-Control": "no-store"
      });
    } catch (err) {
      console.error("Player session creation failed.");
      return sendJson(res, 500, { success: false, message: "Sign-in could not be completed. Please try again." });
    }
  }

  if (pathname === "/api/player/session" && method === "GET") {
    let session;
    try {
      session = await getPlayerSession(req, { throwOnDatabaseError: true });
    } catch (_) {
      console.error("Player session lookup failed.");
      return sendJson(res, 503, {
        success: false,
        authenticated: false,
        message: "Unable to verify your sign-in right now."
      }, { "Cache-Control": "no-store" });
    }
    if (!session) {
      const staleCookie = getCookieValue(req, PLAYER_SESSION_COOKIE);
      return sendJson(res, 200, { success: true, authenticated: false, ...getPlayerEntryMode() }, {
        "Cache-Control": "no-store",
        ...(staleCookie ? { "Set-Cookie": playerSessionCookie("", 0, req) } : {})
      });
    }
    const assignedReward = await getPlayerAssignedReward(session.player_id);
    return sendJson(res, 200, {
      success: true,
      authenticated: true,
      playerId: session.player_id,
      expiresAt: session.expires_at,
      demo: session.mobile_number === DEMO_SESSION_MARKER,
      assignedReward,
      ...getPlayerEntryMode()
    }, { "Cache-Control": "no-store" });
  }

  // Demo player entry: name-only sign-in for local client demonstrations (see DEMO_PLAYER_ENTRY_ENABLED).
  // Issues the same HttpOnly, hashed-token player session as OTP sign-in, under a new "demo_" identity.
  if (pathname === "/api/auth/demo" && method === "POST") {
    if (!DEMO_PLAYER_ENTRY_ENABLED) {
      return sendJson(res, 404, { success: false, message: "Not found." });
    }
    if (!isSameOriginRequest(req)) {
      return sendJson(res, 403, { success: false, message: "Request origin rejected." });
    }
    if (!allowDemoEntry(req)) {
      return sendJson(res, 429, { success: false, message: "Too many attempts. Please wait a few minutes and try again." });
    }
    let body;
    try {
      body = await parseJsonBody(req);
    } catch (_) {
      return sendJson(res, 400, { success: false, message: "Invalid request." });
    }
    const displayName = sanitizeString(typeof body.displayName === "string" ? body.displayName.replace(/\s+/g, " ") : "", 20);
    if (displayName.length < 2 || !/^[\p{L}\p{N}][\p{L}\p{N} .'_-]*$/u.test(displayName) || isPlaceholderPlayerName(displayName)) {
      return sendJson(res, 400, { success: false, message: "Please enter a name of 2–20 letters or numbers." });
    }

    try {
      // Signing in again on this device ends the previous session first.
      const previousToken = getCookieValue(req, PLAYER_SESSION_COOKIE);
      if (/^[A-Za-z0-9_-]{40,60}$/.test(previousToken)) {
        const previousHash = crypto.createHash("sha256").update(previousToken).digest("hex");
        await db.query("UPDATE player_sessions SET revoked_at = $1 WHERE session_token_hash = $2 AND revoked_at IS NULL", [new Date().toISOString(), previousHash]);
      }

      const playerId = DEMO_PLAYER_ID_PREFIX + crypto.randomUUID();
      const rawSessionToken = crypto.randomBytes(32).toString("base64url");
      const sessionTokenHash = crypto.createHash("sha256").update(rawSessionToken).digest("hex");
      const now = new Date();
      const expiresAt = new Date(now.getTime() + DEMO_SESSION_TTL_MS);
      await db.transaction(async (tx) => {
        await tx.query(`
          INSERT INTO players (player_id, display_name, profile_name, highest_score, total_games, created_at, updated_at)
          VALUES ($1, $2, $2, 0, 0, $3, $3)
          ON CONFLICT (player_id) DO NOTHING
        `, [playerId, displayName, now.toISOString()]);
        await tx.query(
          "INSERT INTO player_sessions (session_token_hash, player_id, mobile_number, created_at, expires_at, revoked_at) VALUES ($1, $2, $3, $4, $5, NULL)",
          [sessionTokenHash, playerId, DEMO_SESSION_MARKER, now.toISOString(), expiresAt.toISOString()]
        );
      });
      return sendJson(res, 200, { success: true, demo: true, playerId, displayName, expiresAt: expiresAt.toISOString() }, {
        "Set-Cookie": playerSessionCookie(rawSessionToken, Math.floor(DEMO_SESSION_TTL_MS / 1000), req),
        "Cache-Control": "no-store"
      });
    } catch (err) {
      console.error("Demo player session creation failed.");
      return sendJson(res, 500, { success: false, message: "Couldn't start the demo. Please try again." });
    }
  }

  if (pathname === "/api/auth/logout" && method === "POST") {
    if (!isSameOriginRequest(req)) {
      return sendJson(res, 403, { success: false, message: "Request origin rejected." });
    }
    const rawToken = getCookieValue(req, PLAYER_SESSION_COOKIE);
    if (/^[A-Za-z0-9_-]{40,60}$/.test(rawToken)) {
      const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
      await db.query("UPDATE player_sessions SET revoked_at = $1 WHERE session_token_hash = $2 AND revoked_at IS NULL", [new Date().toISOString(), tokenHash]);
    }
    return sendJson(res, 200, { success: true }, {
      "Set-Cookie": playerSessionCookie("", 0, req),
      "Cache-Control": "no-store"
    });
  }

  // -------------------------------------------------------------------------
  // NEW API: POST /api/game/start (Issue a Server-Side Game Session Nonce)
  // -------------------------------------------------------------------------
  if (pathname === "/api/game/start" && method === "POST") {
    if (!isSameOriginRequest(req)) return sendJson(res, 403, { success: false, message: "Request origin rejected." });
    const authenticatedPlayer = await getPlayerSession(req);
    if (!authenticatedPlayer) return sendJson(res, 401, { success: false, message: "Please sign in to continue." });

    try {
      const playerId = authenticatedPlayer.player_id;
      const gameSessionId = "sess_" + crypto.randomUUID();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 60 * 60 * 1000); // 1 hour session window

      // A newly signed-in player has no players row until their first verified score, but
      // game_sessions.player_id references players. Create a placeholder profile first (never
      // overwriting an existing one) so the very first game can be verified.
      await db.transaction(async (tx) => {
        await tx.query(`
          INSERT INTO players (player_id, display_name, profile_name, highest_score, total_games, created_at, updated_at)
          VALUES ($1, 'Anonymous Feast Guest', NULL, 0, 0, $2, $2)
          ON CONFLICT (player_id) DO NOTHING
        `, [playerId, now.toISOString()]);
        await tx.query(`
          INSERT INTO game_sessions (session_id, player_id, created_at, expires_at)
          VALUES ($1, $2, $3, $4)
        `, [gameSessionId, playerId, now.toISOString(), expiresAt.toISOString()]);
      });

      return sendJson(res, 200, {
        success: true,
        gameSessionId
      });
    } catch (err) {
      console.error("Error creating game session:", err.message);
      return sendJson(res, 500, { success: false, message: "Could not initialize game session." });
    }
  }

  // 1. PUBLIC API: GET /api/leaderboard (Top 10 Global Ranking)
  // -------------------------------------------------------------------------
  if (pathname === "/api/leaderboard" && method === "GET") {
    try {
      // Demo players appear only where demo entry is enabled (never on a production server).
      const rows = await db.query(`
        SELECT id, game_session_id, player_id, display_name, score, food_caught, missed_count, submitted_at
        FROM leaderboard
        ${DEMO_PLAYER_ENTRY_ENABLED ? "" : "WHERE player_id NOT LIKE 'demo\\_%'"}
        ORDER BY score DESC, submitted_at ASC
        LIMIT 10
      `);
      return sendJson(res, 200, {
        success: true,
        tieBreakingRule: "Score DESC, submitted_at ASC",
        leaderboard: rows
      });
    } catch (err) {
      return sendJson(res, 500, { success: false, message: "Database query error" });
    }
  }

  // -------------------------------------------------------------------------
  // Feature Configuration API: GET /api/config/features & POST /api/config/features
  // -------------------------------------------------------------------------
  if (pathname === "/api/config/features" && method === "GET") {
    return sendJson(res, 200, {
      success: true,
      features: GAME_FEATURES,
      config: GAME_CONFIG
    });
  }

  if (pathname === "/api/config/features" && method === "POST") {
    if (!(await checkAdminAuth(req))) {
      return sendJson(res, 401, { success: false, message: "Unauthorized. Admin authentication required." });
    }
    try {
      const body = await parseJsonBody(req);
      if (body && typeof body === "object") {
        if (body.features && typeof body.features === "object") {
          Object.assign(GAME_FEATURES, body.features);
        }
        if (body.config && typeof body.config === "object") {
          // Rule: minimum qualifying score must never fall below 100
          if (body.config.offerEligibilityScore !== undefined) {
            body.config.offerEligibilityScore = Math.max(100, parseInt(body.config.offerEligibilityScore, 10) || 100);
          }
          Object.assign(GAME_CONFIG, body.config);
        }
      }
      return sendJson(res, 200, {
        success: true,
        features: GAME_FEATURES,
        config: GAME_CONFIG
      });
    } catch (_) {
      return sendJson(res, 400, { success: false, message: "Invalid config payload" });
    }
  }

  // -------------------------------------------------------------------------
  // 1b. PUBLIC API: POST /api/player/name (Save & Confirm Player Display Name)
  // -------------------------------------------------------------------------
  if ((pathname === "/api/player/name" || pathname === "/api/player") && method === "POST") {
    if (!isSameOriginRequest(req)) return sendJson(res, 403, { success: false, message: "Request origin rejected." });
    const authenticatedPlayer = await getPlayerSession(req);
    if (!authenticatedPlayer) return sendJson(res, 401, { success: false, message: "Please sign in to continue." });
    try {
      const body = await parseJsonBody(req);
      const { displayName } = body;
      const playerId = authenticatedPlayer.player_id;

      // 2. Validate non-empty display name
      const rawName = typeof displayName === "string" ? displayName.trim() : "";
      if (!rawName) {
        return sendJson(res, 400, { success: false, message: "Display name cannot be empty" });
      }

      const cleanName = sanitizeString(rawName, 20);
      if (!cleanName) {
        return sendJson(res, 400, { success: false, message: "Display name cannot be empty" });
      }

      // 3. Debounce rapid repeat clicks (max 1 save per 250ms per player)
      const now = Date.now();
      const lastPlayerSave = playerNameRateMap.get(playerId) || 0;
      if (now - lastPlayerSave < 250) {
        return sendJson(res, 200, {
          success: true,
          message: "Name saved successfully!",
          displayName: cleanName,
          playerId
        });
      }
      playerNameRateMap.set(playerId, now);

      const nowIso = new Date().toISOString();

      // 4. Upsert player data in PostgreSQL
      await db.query(`
        INSERT INTO players (player_id, display_name, profile_name, highest_score, total_games, created_at, updated_at)
        VALUES ($1, $2, $2, 0, 0, $3, $4)
        ON CONFLICT(player_id) DO UPDATE SET
          display_name = EXCLUDED.display_name,
          profile_name = EXCLUDED.profile_name,
          updated_at = EXCLUDED.updated_at
      `, [playerId, cleanName, nowIso, nowIso]);

      // 5. Update existing leaderboard records for this player so their display name stays in sync
      await db.query(`
        UPDATE leaderboard
        SET display_name = $1
        WHERE player_id = $2
      `, [cleanName, playerId]);

      return sendJson(res, 200, {
        success: true,
        message: "Name saved successfully!",
        displayName: cleanName,
        playerId
      });
    } catch (err) {
      console.error("Error saving player display name:", err.message);
      return sendJson(res, 500, {
        success: false,
        message: "Couldn't save your name. Please try again."
      });
    }
  }

  // Optional GET /api/player?playerId=...
  if ((pathname === "/api/player" || pathname === "/api/player/name") && method === "GET") {
    const authenticatedPlayer = await getPlayerSession(req);
    if (!authenticatedPlayer) return sendJson(res, 401, { success: false, message: "Please sign in to continue." });
    try {
      const pid = authenticatedPlayer.player_id;
      const row = await db.queryOne("SELECT player_id, display_name, profile_name, highest_score, total_games FROM players WHERE player_id = $1", [pid]);
      if (!row) return sendJson(res, 404, { success: false, message: "Player not found" });
      return sendJson(res, 200, { success: true, player: row });
    } catch (_) {
      return sendJson(res, 500, { success: false, message: "Error fetching player" });
    }
  }

  // -------------------------------------------------------------------------
  // 2. PUBLIC API: POST /api/leaderboard (Submit Verified Game Score)
  // -------------------------------------------------------------------------
  if (pathname === "/api/leaderboard" && method === "POST") {
    if (!isSameOriginRequest(req)) return sendJson(res, 403, { success: false, message: "Request origin rejected." });
    const authenticatedPlayer = await getPlayerSession(req);
    if (!authenticatedPlayer) return sendJson(res, 401, { success: false, message: "Please sign in to continue." });
    // Stored, server-verified result for a session this player already consumed (null otherwise).
    const lookupStoredSubmission = async (sessionId) => {
      const row = await db.queryOne(`
        SELECT l.score, l.assigned_offer_id, l.submitted_at
        FROM game_sessions gs
        JOIN leaderboard l ON l.game_session_id = gs.session_id AND l.player_id = gs.player_id
        WHERE gs.session_id = $1 AND gs.player_id = $2 AND gs.used_at IS NOT NULL
      `, [sessionId, authenticatedPlayer.player_id]);
      if (!row) return null;
      const storedScore = Number(row.score);
      const pbRow = await db.queryOne("SELECT highest_score FROM players WHERE player_id = $1", [authenticatedPlayer.player_id]);
      const rankRow = await db.queryOne(
        "SELECT COUNT(*) + 1 AS rank FROM leaderboard WHERE score > $1 OR (score = $1 AND submitted_at < $2)",
        [storedScore, row.submitted_at]
      );
      const storedOffer = row.assigned_offer_id ? getOfferById(row.assigned_offer_id) : null;
      return {
        success: true,
        alreadySubmitted: true,
        rank: rankRow ? parseInt(rankRow.rank, 10) : 1,
        personalBest: pbRow ? pbRow.highest_score : storedScore,
        verifiedScore: storedScore,
        gameSessionId: sessionId,
        assignedOffer: storedOffer ? {
          id: storedOffer.id,
          highlight: storedOffer.highlight,
          subtitle: storedOffer.subtitle,
          condition: storedOffer.condition || "",
          discountPercent: storedOffer.discountPercent,
          minOrderValue: storedOffer.minOrderValue
        } : null
      };
    };
    let submittedSessionId = null;
    try {
      const body = await parseJsonBody(req);
      const { displayName, score, foodCaught, missedCount, durationSeconds, events, gameSessionId } = body;
      const playerId = authenticatedPlayer.player_id;

      // Developer-only score injection is refused outright in production, before any other processing.
      if (body.isDevTest && !DEV_TOOLS_ENABLED) {
        return sendJson(res, 403, { success: false, message: "Dev test score injection is strictly prohibited in production." });
      }

      if (!gameSessionId || typeof gameSessionId !== "string" || gameSessionId.length > 64) {
        return sendJson(res, 400, { success: false, message: "Missing game session identifier." });
      }

      // IDEMPOTENT RETRY: if this player's session was already consumed by a stored score
      // (e.g. the response was lost and the browser retries), return that stored, server-verified
      // result. The resubmitted payload is ignored, so a retry can never change the score, and
      // no second session or leaderboard entry is consumed.
      submittedSessionId = gameSessionId;
      const stored = await lookupStoredSubmission(gameSessionId);
      if (stored) return sendJson(res, 200, stored);

      const numScore = parseInt(score, 10);
      const numCaught = parseInt(foodCaught, 10);
      const numMissed = parseInt(missedCount, 10);
      const numDuration = parseFloat(durationSeconds) || 0;

      if (isNaN(numScore) || numScore < 0 || isNaN(numCaught) || numCaught < 0 || isNaN(numMissed) || numMissed < 0 || numMissed > 10) {
        return sendJson(res, 400, { success: false, message: "Invalid score, caught, or missed food count" });
      }

      let finalVerifiedScore = numScore;
      let finalVerifiedCaught = numCaught;

      // 2. Score Verification: Dev test bypass (dev-only), event log verification, or legacy matching
      if (body.isDevTest) {
        if (!DEV_TOOLS_ENABLED) {
          return sendJson(res, 403, { success: false, message: "Dev test score injection is strictly prohibited in production." });
        }
        finalVerifiedScore = numScore;
        finalVerifiedCaught = numCaught;
      } else if (Array.isArray(events) && events.length > 0) {
        const verification = verifyGameSession(events, numDuration, GAME_FEATURES, GAME_CONFIG);
        if (!verification.valid) {
          // The precise reason stays in server logs; the client gets a generic message.
          console.warn(`Score verification rejected a submission: ${String(verification.message).replace(/[\r\n]+/g, " ").slice(0, 200)}`);
          return sendJson(res, 400, { success: false, message: "Your score could not be verified." });
        }

        // Anti-abuse: verify catch physical rate (max 3.5 items/sec)
        if (verification.verifiedCaught > 5 && numDuration > 0 && (verification.verifiedCaught / numDuration) > 3.5) {
          return sendJson(res, 400, { success: false, message: "Submission failed physical sanity verification" });
        }

        // Use the server-verified score
        finalVerifiedScore = verification.verifiedScore;
        finalVerifiedCaught = verification.verifiedCaught;
      } else {
        // Fallback for requests without event logs: score must match food caught count
        if (isNaN(numScore) || numScore < 0 || isNaN(numCaught) || numCaught < 0 || numScore !== numCaught) {
          return sendJson(res, 400, { success: false, message: "Invalid score or caught count mismatch" });
        }

        // Anti-Abuse Sanity Check: Minimum physical catch rate
        if (numCaught > 5 && numDuration > 0 && (numCaught / numDuration) > 3.5) {
          return sendJson(res, 400, { success: false, message: "Submission failed physical sanity verification" });
        }
      }

      // 3. Submission Rate Limiting: Max 1 submission per 800ms per player (bypassed for dev tests in non-production)
      const now = Date.now();
      const lastSub = submissionRateMap.get(playerId) || 0;
      const isDevBypass = Boolean(body.isDevTest && DEV_TOOLS_ENABLED);
      if (!isDevBypass && (now - lastSub < 800)) {
        return sendJson(res, 429, { success: false, message: "Too many submissions. Please wait a moment." });
      }
      submissionRateMap.set(playerId, now);

      // Reuse a server-saved profile name instead of trusting a browser's cached display name.
      const existingPlayer = await db.queryOne(
        "SELECT profile_name FROM players WHERE player_id = $1",
        [playerId]
      );
      const savedProfileName = sanitizeString(existingPlayer?.profile_name || "", 64);
      const cleanName = savedProfileName.length >= 2
        ? savedProfileName
        : sanitizeString(displayName || "Anonymous Feast Guest", 20);
      const nowIso = new Date().toISOString();

      // SCORE REPLAY PROTECTION: Validate and use the server-issued session nonce
      const result = await db.transaction(async (tx) => {
        const session = await tx.queryOne(
          "SELECT session_id FROM game_sessions WHERE session_id = $1 AND player_id = $2 AND used_at IS NULL AND expires_at > $3 FOR UPDATE",
          [gameSessionId, playerId, nowIso]
        );

        if (!session) {
          throw new Error("REPLAY_OR_EXPIRED");
        }

        // Mark session as used
        await tx.query(
          "UPDATE game_sessions SET used_at = $1, score = $2, food_caught = $3 WHERE session_id = $4",
          [nowIso, finalVerifiedScore, finalVerifiedCaught, gameSessionId]
        );

        // Upsert player record with verified score
        await tx.query(`
          INSERT INTO players (player_id, display_name, profile_name, highest_score, total_games, created_at, updated_at)
          VALUES ($1, $2, NULL, $3, 1, $4, $5)
          ON CONFLICT(player_id) DO UPDATE SET
            display_name = COALESCE(NULLIF(BTRIM(players.profile_name), ''), EXCLUDED.display_name),
            highest_score = CASE WHEN players.highest_score > EXCLUDED.highest_score THEN players.highest_score ELSE EXCLUDED.highest_score END,
            total_games = players.total_games + 1,
            updated_at = EXCLUDED.updated_at
        `, [playerId, cleanName, finalVerifiedScore, nowIso, nowIso]);

        // Assign one of the three offers randomly on the server when the score is eligible
        const minOfferScore = Math.max(100, GAME_CONFIG.offerEligibilityScore || 100);
        const assignedOffer = finalVerifiedScore >= minOfferScore ? pickRandomOffer() : null;

        // Insert score entry with verified score, game_session_id & server-assigned offer
        await tx.query(`
          INSERT INTO leaderboard (game_session_id, player_id, display_name, score, food_caught, missed_count, duration_seconds, assigned_offer_id, submitted_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        `, [gameSessionId, playerId, cleanName, finalVerifiedScore, finalVerifiedCaught, numMissed, numDuration, assignedOffer ? assignedOffer.id : null, nowIso]);

        // Query current player's personal best
        const pbRow = await tx.queryOne("SELECT highest_score FROM players WHERE player_id = $1", [playerId]);

        // Query rank among all scores
        const rankRow = await tx.queryOne(`
          SELECT COUNT(*) + 1 as rank
          FROM leaderboard
          WHERE score > $1 OR (score = $2 AND submitted_at < $3)
        `, [finalVerifiedScore, finalVerifiedScore, nowIso]);

        return {
          rank: rankRow ? parseInt(rankRow.rank, 10) : 1,
          personalBest: pbRow ? pbRow.highest_score : finalVerifiedScore,
          verifiedScore: finalVerifiedScore,
          gameSessionId,
          assignedOffer: assignedOffer ? {
            id: assignedOffer.id,
            highlight: assignedOffer.highlight,
            subtitle: assignedOffer.subtitle,
            condition: assignedOffer.condition || "",
            discountPercent: assignedOffer.discountPercent,
            minOrderValue: assignedOffer.minOrderValue
          } : null
        };
      });

      return sendJson(res, 201, {
        success: true,
        ...result
      });
    } catch (err) {
      if (err.message === "REPLAY_OR_EXPIRED") {
        // A concurrent duplicate of this same submission may have just consumed the session.
        try {
          const stored = submittedSessionId ? await lookupStoredSubmission(submittedSessionId) : null;
          if (stored) return sendJson(res, 200, stored);
        } catch (_) {}
        return sendJson(res, 403, { success: false, message: "Game session is invalid or has already been submitted." });
      }
      console.error("Error processing score submission:", err.message);
      return sendJson(res, 500, { success: false, message: "Error processing score submission" });
    }
  }

  // -------------------------------------------------------------------------
  // 3. PUBLIC API: POST /api/offers/claim (Claim Offer for Score 100+)
  // -------------------------------------------------------------------------
  if (pathname === "/api/offers/claim" && method === "POST") {
    // Demo players may claim only on a local server with demo entry on (the documented demo
    // flow); a production server already refuses demo sessions, and this refuses them too.
    if (!DEMO_PLAYER_ENTRY_ENABLED && await isDemoPlayerRequest(req)) return sendJson(res, 403, { success: false, message: "Offers are available to verified customers only." });
    if (!isSameOriginRequest(req)) return sendJson(res, 403, { success: false, message: "Request origin rejected." });
    const authenticatedPlayer = await getPlayerSession(req);
    if (!authenticatedPlayer) return sendJson(res, 401, { success: false, message: "Please sign in to continue." });
    try {
      const body = await parseJsonBody(req);
      const { gameSessionId, fullName } = body;
      const playerId = authenticatedPlayer.player_id;

      if (!gameSessionId || typeof gameSessionId !== "string") {
        return sendJson(res, 400, { success: false, message: "Missing or invalid game session identifier." });
      }
      if (fullName !== undefined && fullName !== null &&
          (typeof fullName !== "string" || sanitizeString(fullName, 64).length < 2)) {
        return sendJson(res, 400, { success: false, message: "Please enter your full name (2-64 characters)." });
      }
      const rawMobile = `+${authenticatedPlayer.mobile_number}`;
      const cleanEmail = null;
      const nowIso = new Date().toISOString();
      const qrSecret = getConfiguredQrSecret();
      if (!qrSecret) {
        return sendJson(res, 503, { success: false, message: "Offer QR service is temporarily unavailable." });
      }

      // ATOMIC TRANSACTION: Handle claim logic and concurrency
      const result = await db.transaction(async (tx) => {
        // 1. Lock and look up verified server-side game session record
        const sessionRow = await tx.queryOne(
          "SELECT game_session_id, player_id, score, assigned_offer_id, submitted_at FROM leaderboard WHERE game_session_id = $1 AND player_id = $2 FOR UPDATE",
          [gameSessionId, playerId]
        );

        if (!sessionRow) {
          return { error: 404, message: "Game session not found or invalid." };
        }

        // 2. Enforce Server-Side Score Requirement
        const verifiedScore = parseInt(sessionRow.score, 10);
        const minScore = Math.max(100, GAME_CONFIG.offerEligibilityScore || 100);
        if (isNaN(verifiedScore) || verifiedScore < minScore) {
          return { error: 403, message: `Offer is only unlocked for verified scores of ${minScore} points or higher.` };
        }

        // 3. Idempotency Check: Return existing claim if already claimed for this game session
        const existingClaim = await tx.queryOne(
          `SELECT claim_id, game_session_id, player_id, full_name, verified_score,
                  offer_id, offer_title, offer_badge, offer_message, offer_condition,
                  discount_percent, min_order_value, claim_status, created_at
           FROM offer_claims WHERE game_session_id = $1 FOR UPDATE`,
          [gameSessionId]
        );

        if (existingClaim) {
          return {
            alreadyClaimed: true,
            claim: {
              claimId: existingClaim.claim_id,
              gameSessionId: existingClaim.game_session_id,
              qrToken: createQrRedemptionToken(existingClaim.claim_id, existingClaim.game_session_id, qrSecret),
              fullName: existingClaim.full_name,
              verifiedScore: existingClaim.verified_score,
              offer: buildOfferPayload(existingClaim),
              claimStatus: existingClaim.claim_status,
              createdAt: existingClaim.created_at
            }
          };
        }

        // Resolve the server-assigned offer for this game session (or assign once if missing)
        let offer = sessionRow.assigned_offer_id ? getOfferById(sessionRow.assigned_offer_id) : null;
        if (!offer) {
          offer = pickRandomOffer();
          await tx.query(
            "UPDATE leaderboard SET assigned_offer_id = $1 WHERE game_session_id = $2 AND assigned_offer_id IS NULL",
            [offer.id, gameSessionId]
          );
        }

        // 4. Use the saved profile name, or validate and persist the first submitted name.
        const player = await tx.queryOne(
          "SELECT profile_name FROM players WHERE player_id = $1 FOR UPDATE",
          [playerId]
        );
        if (!player) {
          throw new Error("Authenticated player profile is missing.");
        }

        // The name entered on the claim form (shown before every reveal) wins and is saved to the
        // profile; without one, fall back to the saved profile name, or ask for a name (428).
        const savedName = sanitizeString(player.profile_name || "", 64);
        const submittedName = sanitizeString(typeof fullName === "string" ? fullName : "", 64);
        let cleanName = submittedName.length >= 2 ? submittedName : savedName;
        if (cleanName.length < 2) {
          return {
            error: 428,
            code: "player_name_required",
            message: "Please enter your name to claim this offer."
          };
        }
        if (cleanName !== savedName) {
          await tx.query(`
            UPDATE players
            SET profile_name = $1, display_name = $1, updated_at = $2
            WHERE player_id = $3
          `, [cleanName, nowIso, playerId]);
          await tx.query(
            "UPDATE leaderboard SET display_name = $1 WHERE player_id = $2",
            [cleanName, playerId]
          );
        }

        const claimId = "claim_" + crypto.randomUUID();
        await tx.query(`
          INSERT INTO offer_claims (
            claim_id, game_session_id, player_id, full_name, mobile_number, email,
            verified_score, offer_id, offer_title, offer_badge,
            offer_message, offer_condition, discount_percent, min_order_value,
            claim_status, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
        `, [
          claimId,
          gameSessionId,
          playerId,
          cleanName,
          rawMobile,
          cleanEmail,
          verifiedScore,
          offer.id,
          offer.title,
          offer.badge,
          offer.message || "",
          offer.condition || "",
          offer.discountPercent || 0,
          offer.minOrderValue || 0,
          "unlocked",
          nowIso
        ]);

        // Record tracking event
        const eventMeta = JSON.stringify({ claimId, offerId: offer.id, verifiedScore });
        await tx.query(`
          INSERT INTO analytics_events (player_id, session_id, event_name, event_metadata, created_at)
          VALUES ($1, $2, 'offer_claim_success', $3, $4)
        `, [playerId, gameSessionId, eventMeta, nowIso]);

        return {
          success: true,
          claim: {
            claimId,
            gameSessionId,
            qrToken: createQrRedemptionToken(claimId, gameSessionId, qrSecret),
            fullName: cleanName,
            verifiedScore,
            offer,
            claimStatus: "unlocked",
            createdAt: nowIso
          }
        };
      });

      if (result.error) {
        return sendJson(res, result.error, {
          success: false,
          code: result.code,
          message: result.message
        });
      }

      if (result.alreadyClaimed) {
        return sendJson(res, 200, {
          success: true,
          alreadyClaimed: true,
          claim: result.claim
        });
      }

      return sendJson(res, 201, {
        success: true,
        claim: result.claim
      });

    } catch (err) {
      console.error("Error processing offer claim:", err.message);
      // Handle unique constraint violation just in case of race between outer check and transaction commit
      if (err.code === '23505') {
          return sendJson(res, 409, { success: false, message: "Claim already in progress for this session." });
      }
      return sendJson(res, 500, { success: false, message: "Unable to record your offer claim. Please try again." });
    }
  }

  // -------------------------------------------------------------------------
  // 4. PUBLIC API: GET /api/offers/claim (Retrieve Existing Claim for Session)
  // -------------------------------------------------------------------------
  if (pathname === "/api/offers/claim" && method === "GET") {
    // Demo players may claim only on a local server with demo entry on (the documented demo
    // flow); a production server already refuses demo sessions, and this refuses them too.
    if (!DEMO_PLAYER_ENTRY_ENABLED && await isDemoPlayerRequest(req)) return sendJson(res, 403, { success: false, message: "Offers are available to verified customers only." });
    const authenticatedPlayer = await getPlayerSession(req);
    if (!authenticatedPlayer) return sendJson(res, 401, { success: false, message: "Please sign in to continue." });
    try {
      const gameSessionId = parsedUrl.searchParams.get("gameSessionId") || "";
      const playerId = authenticatedPlayer.player_id;
      if (!gameSessionId) return sendJson(res, 400, { success: false, message: "Missing gameSessionId." });

      const claim = await db.queryOne(
        `SELECT claim_id, game_session_id, player_id, full_name, verified_score,
                offer_id, offer_title, offer_badge, offer_message, offer_condition,
                discount_percent, min_order_value, claim_status, created_at
         FROM offer_claims WHERE game_session_id = $1 AND player_id = $2`,
        [gameSessionId, playerId]
      );

      if (!claim) {
        return sendJson(res, 404, { success: false, message: "No offer claim found for this session." });
      }
      const qrSecret = getConfiguredQrSecret();
      if (!qrSecret) {
        return sendJson(res, 503, { success: false, message: "Offer QR service is temporarily unavailable." });
      }

      return sendJson(res, 200, {
        success: true,
        claim: {
          claimId: claim.claim_id,
          gameSessionId: claim.game_session_id,
          qrToken: createQrRedemptionToken(claim.claim_id, claim.game_session_id, qrSecret),
          fullName: claim.full_name,
          verifiedScore: claim.verified_score,
          offer: buildOfferPayload(claim),
          claimStatus: claim.claim_status,
          createdAt: claim.created_at
        }
      });
    } catch (err) {
      return sendJson(res, 500, { success: false, message: "Error retrieving offer claim." });
    }
  }

  // -------------------------------------------------------------------------
  // 5. PUBLIC API: POST /api/analytics/events (Privacy-Conscious Tracking)
  // -------------------------------------------------------------------------
  if (pathname === "/api/analytics/events" && method === "POST") {
    if (!isSameOriginRequest(req)) return sendJson(res, 403, { success: false, message: "Request origin rejected." });
    const authenticatedPlayer = await getPlayerSession(req);
    if (!authenticatedPlayer) return sendJson(res, 401, { success: false, message: "Please sign in to continue." });
    try {
      const body = await parseJsonBody(req);
      const { sessionId, eventName, metadata } = body;
      const playerId = authenticatedPlayer.player_id;

      if (!playerId || !sessionId || !eventName) {
        return sendJson(res, 400, { success: false, message: "Missing required tracking attributes" });
      }

      // Event deduplication: prevent duplicate event within 500ms
      const dedupKey = `${playerId}_${sessionId}_${eventName}_${JSON.stringify(metadata || {})}`;
      const now = Date.now();
      const lastSent = eventDedupMap.get(dedupKey) || 0;
      if (now - lastSent < 500) {
        return sendJson(res, 200, { success: true, deduplicated: true });
      }
      eventDedupMap.set(dedupKey, now);

      if (eventDedupMap.size > 2000) {
        for (const [k, ts] of eventDedupMap) {
          if (now - ts > 10000) eventDedupMap.delete(k);
        }
      }

      const cleanEvent = sanitizeString(eventName, 40);
      const nowIso = new Date().toISOString();
      const metaString = typeof metadata === "object" ? JSON.stringify(metadata) : "{}";

      await db.query(`
        INSERT INTO analytics_events (player_id, session_id, event_name, event_metadata, created_at)
        VALUES ($1, $2, $3, $4, $5)
      `, [playerId, sessionId, cleanEvent, metaString, nowIso]);

      return sendJson(res, 201, { success: true });
    } catch (err) {
      return sendJson(res, 500, { success: false, message: "Error recording event" });
    }
  }

  // -------------------------------------------------------------------------
  // 6. ADMIN API: POST /api/admin/login (Owner Authentication)
  // -------------------------------------------------------------------------
  if (pathname === "/api/admin/login" && method === "POST") {
    try {
      const configuredPassword = getValidatedAdminPassword();
      if (!configuredPassword) {
        return sendJson(res, 503, {
          success: false,
          message: isProductionServer
            ? "Administrative login is disabled in production: A secure ADMIN_PASSWORD environment variable (minimum 10 characters, non-default) must be configured."
            : "Administrative login is currently unconfigured."
        });
      }

      // Login CSRF protection: only the dashboard's own origin may create an admin session.
      if (!isSameOriginRequest(req)) {
        return sendJson(res, 403, { success: false, message: "Cross-origin admin login is not allowed." });
      }

      const body = await parseJsonBody(req);
      const { password } = body;

      const inputPass = typeof password === "string" ? password : "";
      const inputBuffer = Buffer.from(inputPass);
      const expectedBuffer = Buffer.from(configuredPassword);
      const isMatch = (
        inputBuffer.length === expectedBuffer.length &&
        crypto.timingSafeEqual(inputBuffer, expectedBuffer)
      );

      if (!isMatch) {
        return sendJson(res, 401, { success: false, message: "Invalid administrative password" });
      }

      const sessionToken = crypto.randomBytes(32).toString("hex");
      const now = new Date();
      const nowIso = now.toISOString();
      const expiresAt = new Date(now.getTime() + ADMIN_SESSION_TTL_MS).toISOString();

      // Housekeeping: drop expired admin sessions (admin_sessions only; no player data touched).
      await db.query("DELETE FROM admin_sessions WHERE expires_at <= $1", [nowIso]);
      await db.query(
        "INSERT INTO admin_sessions (session_token, created_at, expires_at) VALUES ($1, $2, $3)",
        [hashAdminToken(sessionToken), nowIso, expiresAt]
      );

      // The token is delivered only via the HttpOnly cookie, never in the JSON body.
      return sendJson(res, 200, { success: true, authenticated: true, expiresAt }, {
        "Set-Cookie": adminSessionCookie(sessionToken, Math.floor(ADMIN_SESSION_TTL_MS / 1000), req),
        "Cache-Control": "no-store"
      });
    } catch (err) {
      return sendJson(res, 500, { success: false, message: "Error during admin authentication" });
    }
  }

  // -------------------------------------------------------------------------
  // ADMIN API: GET /api/admin/session (restore session on page load)
  // -------------------------------------------------------------------------
  if (pathname === "/api/admin/session" && method === "GET") {
    const session = await getAdminSession(req);
    if (session.status === "valid") {
      return sendJson(res, 200, { success: true, authenticated: true, expiresAt: session.expiresAt }, {
        "Cache-Control": "no-store"
      });
    }
    if (session.status === "error") {
      // Keep the cookie: a transient database failure must not log the admin out.
      return sendJson(res, 503, { success: false, authenticated: false, message: "Unable to verify admin session." }, {
        "Cache-Control": "no-store"
      });
    }
    return sendJson(res, 401, { success: false, authenticated: false, message: "Admin session expired or invalid." }, {
      "Cache-Control": "no-store",
      ...(session.status === "invalid" ? { "Set-Cookie": adminSessionCookie("", 0, req) } : {})
    });
  }

  // -------------------------------------------------------------------------
  // ADMIN API: POST /api/admin/logout (revoke session)
  // -------------------------------------------------------------------------
  if (pathname === "/api/admin/logout" && method === "POST") {
    if (!isSameOriginRequest(req)) {
      return sendJson(res, 403, { success: false, message: "Cross-origin admin logout is not allowed." });
    }
    const rawToken = getCookieValue(req, ADMIN_SESSION_COOKIE);
    if (ADMIN_TOKEN_PATTERN.test(rawToken)) {
      try {
        await db.query("DELETE FROM admin_sessions WHERE session_token = $1", [hashAdminToken(rawToken)]);
      } catch (_) {
        return sendJson(res, 500, { success: false, message: "Unable to revoke admin session." });
      }
    }
    return sendJson(res, 200, { success: true, authenticated: false }, {
      "Set-Cookie": adminSessionCookie("", 0, req),
      "Cache-Control": "no-store"
    });
  }

  // -------------------------------------------------------------------------
  // 7. ADMIN API: GET /api/admin/analytics/overview (Metrics Aggregation)
  // -------------------------------------------------------------------------
  if (pathname === "/api/admin/analytics/overview" && method === "GET") {
    if (!(await checkAdminAuth(req))) {
      return sendJson(res, 401, { success: false, message: "Unauthorized. Admin authentication required." });
    }

    try {
      const uniquePlayers = (await db.queryOne("SELECT COUNT(DISTINCT player_id) as count FROM analytics_events"))?.count || 0;
      const pageVisits = (await db.queryOne("SELECT COUNT(*) as count FROM analytics_events WHERE event_name = 'page_visit'"))?.count || 0;
      const gamesStarted = (await db.queryOne("SELECT COUNT(*) as count FROM analytics_events WHERE event_name = 'game_start'"))?.count || 0;
      const gamesCompleted = (await db.queryOne("SELECT COUNT(*) as count FROM analytics_events WHERE event_name = 'game_complete'"))?.count || 0;
      const replays = (await db.queryOne("SELECT COUNT(*) as count FROM analytics_events WHERE event_name = 'game_replay'"))?.count || 0;
      const abandoned = (await db.queryOne("SELECT COUNT(*) as count FROM analytics_events WHERE event_name = 'game_abandon'"))?.count || 0;
      const ctaClicks = (await db.queryOne("SELECT COUNT(*) as count FROM analytics_events WHERE event_name = 'cta_click'"))?.count || 0;
      const offersClaimed = (await db.queryOne("SELECT COUNT(*) as count FROM offer_claims"))?.count || 0;

      const scoreStats = await db.queryOne("SELECT MAX(score) as max_score, AVG(score) as avg_score FROM leaderboard");
      const highestScore = scoreStats?.max_score || 0;
      const averageScore = Math.round(Number(scoreStats?.avg_score || 0));

      return sendJson(res, 200, {
        success: true,
        metrics: {
          uniquePlayers: Number(uniquePlayers),
          pageVisits: Number(pageVisits),
          gamesStarted: Number(gamesStarted),
          gamesCompleted: Number(gamesCompleted),
          replays: Number(replays),
          abandoned: Number(abandoned),
          ctaClicks: Number(ctaClicks),
          offersClaimed: Number(offersClaimed),
          highestScore: Number(highestScore),
          averageScore
        }
      });
    } catch (err) {
      return sendJson(res, 500, { success: false, message: "Error computing overview metrics" });
    }
  }

  // -------------------------------------------------------------------------
  // 7b. ADMIN API: GET /api/admin/offers/customers (Customer Offer Management)
  // Read-only. A customer is a MSG91-verified mobile number. player_sessions rows are written
  // only after server-side MSG91 verification, so guest-only/unverified players never appear.
  // Each player identity belongs to the verified mobile that created it (its first session);
  // all of that mobile's games are grouped together regardless of the names used, and
  // different mobiles are never merged, even when names match.
  //   no ?mobile  -> every eligible customer, claimed and unclaimed
  //   ?mobile=... -> eligible customers whose verified mobile matches (claimed or not)
  // totals always describe all eligible customers (not just the search results).
  // -------------------------------------------------------------------------
  if (pathname === "/api/admin/offers/customers" && method === "GET") {
    if (!(await checkAdminAuth(req))) {
      return sendJson(res, 401, { success: false, message: "Unauthorized. Admin authentication required." });
    }

    try {
      const minScore = getOfferMinScore();
      const mobileDigits = String(parsedUrl.searchParams.get("mobile") || "").replace(/\D/g, "").slice(0, 15);
      const mobileFilter = mobileDigits.length >= 3 ? mobileDigits : null;
      const rows = await db.query(`
        ${VERIFIED_CUSTOMERS_SQL}
        SELECT cu.mobile, cu.best_score, cu.qualifying_games, cu.last_at, cu.names, cu.profile_names,
               COALESCE(lc.offer_id, la.assigned_offer_id, $2) AS offer_id,
               COALESCE(lc.offer_title, $3) AS offer_title,
               COALESCE(lc.offer_badge, $4) AS offer_badge,
               lc.claim_id AS claim_id, lc.offer_message, lc.offer_condition,
               lc.created_at AS unlocked_at, lc.full_name AS claim_name,
               r.claim_id AS redeemed_claim_id, COALESCE(r.redeemed_at, r.created_at) AS claimed_at
        FROM customers cu
        LEFT JOIN LATERAL (
          SELECT c.claim_id, c.offer_id, c.offer_title, c.offer_badge, c.offer_message, c.offer_condition, c.created_at, c.full_name
          FROM offer_claims c
          WHERE c.player_id = ANY(cu.player_ids) OR regexp_replace(c.mobile_number, '[^0-9]', '', 'g') = cu.mobile
          ORDER BY c.created_at DESC
          LIMIT 1
        ) lc ON TRUE
        LEFT JOIN LATERAL (
          SELECT l.assigned_offer_id
          FROM leaderboard l
          WHERE l.player_id = ANY(cu.player_ids) AND l.assigned_offer_id IS NOT NULL
          ORDER BY l.submitted_at DESC, l.id DESC
          LIMIT 1
        ) la ON TRUE
        LEFT JOIN LATERAL (
          SELECT c.claim_id, c.redeemed_at, c.created_at
          FROM offer_claims c
          WHERE c.claim_status = 'claimed'
            AND c.offer_id = COALESCE(lc.offer_id, la.assigned_offer_id, $2)
            AND (c.player_id = ANY(cu.player_ids) OR regexp_replace(c.mobile_number, '[^0-9]', '', 'g') = cu.mobile)
          ORDER BY c.redeemed_at DESC NULLS LAST, c.created_at DESC
          LIMIT 1
        ) r ON TRUE
        ORDER BY cu.best_score DESC, cu.last_at DESC
        LIMIT 5000
      `, [minScore, DEFAULT_OFFER.id, DEFAULT_OFFER.title, DEFAULT_OFFER.badge]);

      const all = (rows || []).map((row) => {
        const claimed = Boolean(row.redeemed_claim_id);
        const names = describeCustomerNames(row.profile_names, row.names, row.claim_name);
        const offerMeta = getOfferById(row.offer_id) || DEFAULT_OFFER;
        return {
          customerId: row.mobile,
          claimId: row.claim_id || null,
          mobileNumber: formatIndianMobileDisplay(row.mobile),
          name: names.name,
          otherNames: names.otherNames,
          score: Number(row.best_score),
          qualifyingGames: Number(row.qualifying_games),
          offer: {
            id: row.offer_id,
            title: row.offer_title,
            badge: row.offer_badge,
            highlight: offerMeta.highlight,
            subtitle: offerMeta.subtitle,
            message: row.offer_message || offerMeta.message,
            condition: row.offer_condition || offerMeta.condition || ""
          },
          claimed,
          claimStatus: claimed ? "claimed" : "unclaimed",
          claimedAt: claimed ? row.claimed_at : null,
          unlockedInGame: Boolean(row.unlocked_at),
          lastPlayedAt: row.last_at
        };
      });
      // Every eligible customer is listed, claimed or not: unclaimed first (staff action needed),
      // then claimed; each group keeps the highest-score-first order from the query.
      const ordered = [...all.filter((c) => !c.claimed), ...all.filter((c) => c.claimed)];
      const customers = mobileFilter
        ? ordered.filter((c) => c.customerId.includes(mobileFilter))
        : ordered;

      return sendJson(res, 200, {
        success: true,
        minScore,
        search: mobileFilter,
        totals: {
          eligible: all.length,
          claimed: all.filter((c) => c.claimed).length,
          unclaimed: all.filter((c) => !c.claimed).length
        },
        customers
      }, { "Cache-Control": "no-store" });
    } catch (err) {
      console.error("Customer offer list query failed.");
      return sendJson(res, 500, { success: false, message: "Error loading customer offers" });
    }
  }

  // -------------------------------------------------------------------------
  // 7c. ADMIN API: POST /api/admin/offers/claim (staff confirms a customer's offer)
  // Body: { customerId } = the customer's verified mobile number (digits) from the list.
  //  - Admin session + same-origin required; the customer is re-validated on the server
  //    (verified mobile with a qualifying score) inside the transaction.
  //  - Serialized per verified mobile with a transaction-scoped advisory lock and backed by the
  //    uq_offer_claims_mobile_offer_claimed unique index: double clicks and concurrent staff
  //    devices produce exactly one claim; repeats return the existing claim.
  //  - Reuses the customer's latest in-game claim record (only claim_status and redeemed_at
  //    change); creates a record only when none exists. Other claim records are untouched.
  // -------------------------------------------------------------------------
  if (pathname === "/api/admin/offers/claim" && method === "POST") {
    if (!isSameOriginRequest(req)) {
      return sendJson(res, 403, { success: false, message: "Cross-origin admin requests are not allowed." });
    }
    if (!(await checkAdminAuth(req))) {
      return sendJson(res, 401, { success: false, message: "Unauthorized. Admin authentication required." });
    }

    let body;
    try {
      body = await parseJsonBody(req);
    } catch (_) {
      return sendJson(res, 400, { success: false, message: "Invalid claim request." });
    }
    const mobile = normalizeIndianMobile(typeof body.customerId === "string" ? body.customerId : "");
    if (!mobile) {
      return sendJson(res, 400, { success: false, message: "Invalid customer." });
    }

    const claimView = (row) => ({
      customerId: mobile,
      mobileNumber: formatIndianMobileDisplay(mobile),
      claimId: row.claim_id,
      claimStatus: "claimed",
      claimedAt: row.redeemed_at || row.created_at,
      offer: { id: row.offer_id, title: row.offer_title, badge: row.offer_badge }
    });
    const findRedeemed = (q, playerIds, offerId) => q.queryOne(`
      SELECT claim_id, offer_id, offer_title, offer_badge, redeemed_at, created_at
      FROM offer_claims
      WHERE claim_status = 'claimed' AND offer_id = $3
        AND (player_id = ANY($1) OR regexp_replace(mobile_number, '[^0-9]', '', 'g') = $2)
      ORDER BY redeemed_at DESC NULLS LAST, created_at DESC
      LIMIT 1
    `, [playerIds, mobile, offerId]);
    const loadCustomer = (q) => q.queryOne(`
      ${VERIFIED_CUSTOMERS_SQL}
      SELECT mobile, best_score, player_ids, names, profile_names FROM customers WHERE mobile = $2
    `, [getOfferMinScore(), mobile]);

    try {
      const result = await db.transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`offer-claim:${mobile}`]);

        const customer = await loadCustomer(tx);
        if (!customer) {
          return { error: 404, message: "No verified customer with a qualifying score was found for this mobile number." };
        }
        const playerIds = customer.player_ids;
        const latest = await tx.queryOne(`
          SELECT claim_id, offer_id, offer_title, offer_badge, full_name
          FROM offer_claims
          WHERE player_id = ANY($1) OR regexp_replace(mobile_number, '[^0-9]', '', 'g') = $2
          ORDER BY created_at DESC
          LIMIT 1
        `, [playerIds, mobile]);
        const offer = latest
          ? { id: latest.offer_id, title: latest.offer_title, badge: latest.offer_badge }
          : { id: DEFAULT_OFFER.id, title: DEFAULT_OFFER.title, badge: DEFAULT_OFFER.badge };

        const already = await findRedeemed(tx, playerIds, offer.id);
        if (already) return { alreadyClaimed: true, claim: claimView(already) };

        const nowIso = new Date().toISOString();
        // Reuse the latest unconfirmed record for this offer that belongs to this verified mobile.
        const pending = await tx.queryOne(`
          SELECT claim_id FROM offer_claims
          WHERE player_id = ANY($1) AND offer_id = $2 AND claim_status <> 'claimed'
            AND regexp_replace(mobile_number, '[^0-9]', '', 'g') = $3
          ORDER BY created_at DESC
          LIMIT 1
        `, [playerIds, offer.id, mobile]);
        if (pending) {
          const updated = await tx.queryOne(`
            UPDATE offer_claims SET claim_status = 'claimed', redeemed_at = $2
            WHERE claim_id = $1 AND claim_status <> 'claimed'
            RETURNING claim_id, offer_id, offer_title, offer_badge, redeemed_at, created_at
          `, [pending.claim_id, nowIso]);
          return { claimed: true, claim: claimView(updated) };
        }

        // No usable record: attach a new one to the customer's best qualifying game without a claim.
        const game = await tx.queryOne(`
          SELECT l.game_session_id, l.score
          FROM leaderboard l
          WHERE l.player_id = ANY($1) AND l.score >= $2 AND l.game_session_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM offer_claims c WHERE c.game_session_id = l.game_session_id)
          ORDER BY l.score DESC, l.submitted_at ASC
          LIMIT 1
        `, [playerIds, getOfferMinScore()]);
        if (!game) {
          return { error: 409, message: "This customer's game record cannot be linked to a claim." };
        }
        const names = describeCustomerNames(customer.profile_names, customer.names, latest && latest.full_name);
        const ownerRow = await tx.queryOne(
          "SELECT player_id FROM leaderboard WHERE game_session_id = $1", [game.game_session_id]);
        const inserted = await tx.queryOne(`
          INSERT INTO offer_claims (
            claim_id, game_session_id, player_id, full_name, mobile_number, email,
            verified_score, offer_id, offer_title, offer_badge, claim_status, created_at, redeemed_at
          ) VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, $8, $9, 'claimed', $10, $10)
          RETURNING claim_id, offer_id, offer_title, offer_badge, redeemed_at, created_at
        `, ["claim_" + crypto.randomUUID(), game.game_session_id, ownerRow.player_id,
            sanitizeString(names.name || "Customer", 100), `+${mobile}`,
            Number(game.score), offer.id, offer.title, offer.badge, nowIso]);
        return { claimed: true, claim: claimView(inserted) };
      });

      if (result.error) {
        return sendJson(res, result.error, { success: false, message: result.message });
      }
      return sendJson(res, 200, { success: true, alreadyClaimed: Boolean(result.alreadyClaimed), claim: result.claim }, { "Cache-Control": "no-store" });
    } catch (err) {
      if (err && err.code === "23505") {
        // A concurrent request won the race (unique index). Report the claim that now exists.
        try {
          const customer = await loadCustomer(db);
          if (customer) {
            const existing = await db.queryOne(`
              SELECT claim_id, offer_id, offer_title, offer_badge, redeemed_at, created_at FROM offer_claims
              WHERE claim_status = 'claimed' AND (player_id = ANY($1) OR regexp_replace(mobile_number, '[^0-9]', '', 'g') = $2)
              ORDER BY redeemed_at DESC NULLS LAST LIMIT 1`, [customer.player_ids, mobile]);
            if (existing) {
              return sendJson(res, 200, { success: true, alreadyClaimed: true, claim: claimView(existing) }, { "Cache-Control": "no-store" });
            }
          }
        } catch (_) {}
        return sendJson(res, 409, { success: false, message: "The claim was updated by another request. Please refresh and try again." });
      }
      console.error("Staff offer claim failed.");
      return sendJson(res, 500, { success: false, message: "Could not complete the claim. Please try again." });
    }
  }

function maskIndianMobile(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (!digits) return null;
  if (/^91[6-9]\d{9}$/.test(digits)) return `+91 ••••••${digits.slice(-4)}`;
  if (digits.length > 4) return `${"•".repeat(digits.length - 4)}${digits.slice(-4)}`;
  return digits;
}

function buildQrClaimPreview(row) {
  const offer = buildOfferPayload(row);
  return {
    claimId: row.claim_id,
    gameSessionId: row.game_session_id,
    customerId: normalizeIndianMobile(row.mobile_number) || null,
    customerName: row.full_name,
    mobileNumber: maskIndianMobile(row.mobile_number),
    verifiedScore: Number(row.verified_score),
    offerTitle: offer.highlight || offer.title,
    offer,
    claimStatus: row.claim_status,
    createdAt: row.created_at,
    redeemedAt: row.redeemed_at || null
  };
}

async function authenticateAndVerifyQrAdminRequest(req, res) {
  if (!isSameOriginRequest(req)) {
    sendJson(res, 403, { success: false, message: "Cross-origin admin requests are not allowed." });
    return null;
  }
  if (!(await checkAdminAuth(req)) && !(await checkScannerAuth(req))) {
    sendJson(res, 401, { success: false, message: "Unauthorized. Admin or scanner authorization required." });
    return null;
  }
  let body;
  try {
    body = await parseJsonBody(req);
  } catch (_) {
    sendJson(res, 400, { success: false, message: "Invalid QR request." });
    return null;
  }
  const qrToken = body && typeof body.qrToken === "string" ? body.qrToken.trim() : "";
  if (!qrToken) {
    sendJson(res, 400, { success: false, message: "Missing QR token." });
    return null;
  }
  const qrSecret = getConfiguredQrSecret();
  if (!qrSecret) {
    sendJson(res, 503, { success: false, message: "Offer QR service is temporarily unavailable." });
    return null;
  }
  const verified = verifyQrRedemptionToken(qrToken, qrSecret);
  if (!verified.valid) {
    sendJson(res, 400, { success: false, message: "Invalid or tampered QR token." });
    return null;
  }
  let expectedCustomerId = null;
  if (body && body.expectedCustomerId !== undefined && body.expectedCustomerId !== null && body.expectedCustomerId !== "") {
    expectedCustomerId = normalizeIndianMobile(typeof body.expectedCustomerId === "string" ? body.expectedCustomerId : "");
    if (!expectedCustomerId) {
      sendJson(res, 400, { success: false, message: "Invalid expected customer identifier." });
      return null;
    }
  }
  let expectedClaimId = null;
  if (body && body.expectedClaimId !== undefined && body.expectedClaimId !== null && body.expectedClaimId !== "") {
    if (typeof body.expectedClaimId !== "string" || body.expectedClaimId.trim().length === 0 || body.expectedClaimId.trim().length > 64) {
      sendJson(res, 400, { success: false, message: "Invalid expected claim identifier." });
      return null;
    }
    expectedClaimId = body.expectedClaimId.trim();
  }
  return { ...verified, expectedCustomerId, expectedClaimId };
}

  // -------------------------------------------------------------------------
  // 7c-2. SCANNER AUTH APIs: POST /api/scanner/auth, POST /api/scanner/logout, GET /api/scanner/session
  // -------------------------------------------------------------------------
  if (pathname === "/api/scanner/session" && method === "GET") {
    const adminAuthorized = await checkAdminAuth(req);
    const scannerAuthorized = await checkScannerAuth(req);
    return sendJson(res, 200, {
      success: true,
      authorized: adminAuthorized || scannerAuthorized,
      adminAuthorized,
      scannerAuthorized
    }, { "Cache-Control": "no-store" });
  }

  if (pathname === "/api/scanner/auth" && method === "POST") {
    try {
      const configuredPasscode = getValidatedScannerPasscode();
      if (!configuredPasscode) {
        return sendJson(res, 503, {
          success: false,
          message: "Scanner authorization is not configured on this server."
        });
      }
      if (!getConfiguredQrSecret()) {
        return sendJson(res, 503, {
          success: false,
          message: "Scanner session service is temporarily unavailable."
        });
      }
      if (!isSameOriginRequest(req)) {
        return sendJson(res, 403, { success: false, message: "Cross-origin scanner authorization is not allowed." });
      }
      const body = await parseJsonBody(req);
      const rawInput = body && typeof body.passcode === "string"
        ? body.passcode
        : (body && typeof body.password === "string" ? body.password : "");
      const inputHash = crypto.createHash("sha256").update(rawInput).digest();
      const expectedHash = crypto.createHash("sha256").update(configuredPasscode).digest();
      if (!rawInput || !crypto.timingSafeEqual(inputHash, expectedHash)) {
        return sendJson(res, 401, { success: false, message: "Invalid scanner passcode." });
      }
      const expiresAtMs = Date.now() + SCANNER_SESSION_TTL_MS;
      const sessionToken = createScannerSessionToken(expiresAtMs);
      if (!sessionToken) {
        return sendJson(res, 503, { success: false, message: "Scanner session service is temporarily unavailable." });
      }
      return sendJson(res, 200, {
        success: true,
        authorized: true,
        expiresAt: new Date(expiresAtMs).toISOString()
      }, {
        "Set-Cookie": scannerSessionCookie(sessionToken, Math.floor(SCANNER_SESSION_TTL_MS / 1000), req),
        "Cache-Control": "no-store"
      });
    } catch (_) {
      return sendJson(res, 400, { success: false, message: "Invalid scanner authorization request." });
    }
  }

  if (pathname === "/api/scanner/logout" && method === "POST") {
    if (!isSameOriginRequest(req)) {
      return sendJson(res, 403, { success: false, message: "Cross-origin scanner logout is not allowed." });
    }
    return sendJson(res, 200, { success: true, authorized: false }, {
      "Set-Cookie": scannerSessionCookie("", 0, req),
      "Cache-Control": "no-store"
    });
  }

  // -------------------------------------------------------------------------
  // 7d. ADMIN API: POST /api/admin/offers/qr/preview
  // Verifies signed QR token and returns claim preview without modifying the DB.
  // -------------------------------------------------------------------------
  if (pathname === "/api/admin/offers/qr/preview" && method === "POST") {
    const verified = await authenticateAndVerifyQrAdminRequest(req, res);
    if (!verified) return;

    try {
      const row = await db.queryOne(`
        SELECT claim_id, game_session_id, player_id, full_name, mobile_number,
               verified_score, offer_id, offer_title, offer_badge, offer_message,
               offer_condition, discount_percent, min_order_value, claim_status,
               created_at, redeemed_at
        FROM offer_claims
        WHERE claim_id = $1 AND game_session_id = $2
      `, [verified.claimId, verified.gameSessionId]);

      if (!row) {
        return sendJson(res, 404, { success: false, message: "No matching offer claim was found for this QR code." });
      }
      if (verified.expectedCustomerId) {
        const claimMobile = normalizeIndianMobile(row.mobile_number) || String(row.mobile_number || "").replace(/\D/g, "");
        if (claimMobile !== verified.expectedCustomerId) {
          return sendJson(res, 409, { success: false, code: "customer_mismatch", message: "This QR code belongs to a different customer." });
        }
      }
      if (verified.expectedClaimId && (verified.claimId !== verified.expectedClaimId || row.claim_id !== verified.expectedClaimId)) {
        return sendJson(res, 409, { success: false, code: "claim_mismatch", message: "This QR code does not belong to the selected customer offer." });
      }

      let alreadyRedeemed = row.claim_status === "claimed";
      let duplicateOfferClaimed = false;
      if (!alreadyRedeemed) {
        const mobileDigits = normalizeIndianMobile(row.mobile_number) || String(row.mobile_number || "").replace(/\D/g, "");
        if (mobileDigits) {
          const existingOfferClaim = await db.queryOne(`
            SELECT claim_id FROM offer_claims
            WHERE claim_status = 'claimed' AND offer_id = $1
              AND regexp_replace(mobile_number, '[^0-9]', '', 'g') = $2
            LIMIT 1
          `, [row.offer_id, mobileDigits]);
          if (existingOfferClaim) {
            alreadyRedeemed = true;
            duplicateOfferClaimed = true;
          }
        }
      }

      return sendJson(res, 200, {
        success: true,
        alreadyRedeemed,
        duplicateOfferClaimed,
        claim: buildQrClaimPreview(row)
      }, { "Cache-Control": "no-store" });
    } catch (err) {
      console.error("QR preview lookup failed.");
      return sendJson(res, 500, { success: false, message: "Could not verify this QR code right now." });
    }
  }

  // -------------------------------------------------------------------------
  // 7e. ADMIN API: POST /api/admin/offers/qr/redeem
  // Verifies signed QR token and atomically redeems the exact unlocked claim.
  // -------------------------------------------------------------------------
  if (pathname === "/api/admin/offers/qr/redeem" && method === "POST") {
    const verified = await authenticateAndVerifyQrAdminRequest(req, res);
    if (!verified) return;

    try {
      const result = await db.transaction(async (tx) => {
        const lookup = await tx.queryOne(
          "SELECT mobile_number FROM offer_claims WHERE claim_id = $1 AND game_session_id = $2",
          [verified.claimId, verified.gameSessionId]
        );
        if (!lookup) {
          return { error: 404, message: "No matching offer claim was found for this QR code." };
        }

        const mobileDigits = normalizeIndianMobile(lookup.mobile_number) || String(lookup.mobile_number || "").replace(/\D/g, "");
        const lockKey = mobileDigits ? `offer-claim:${mobileDigits}` : `qr-claim:${verified.claimId}`;
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);

        const row = await tx.queryOne(`
          SELECT claim_id, game_session_id, player_id, full_name, mobile_number,
                 verified_score, offer_id, offer_title, offer_badge, offer_message,
                 offer_condition, discount_percent, min_order_value, claim_status,
                 created_at, redeemed_at
          FROM offer_claims
          WHERE claim_id = $1 AND game_session_id = $2
          FOR UPDATE
        `, [verified.claimId, verified.gameSessionId]);

        if (!row) {
          return { error: 404, message: "No matching offer claim was found for this QR code." };
        }
        if (verified.expectedCustomerId && mobileDigits !== verified.expectedCustomerId) {
          return { error: 409, message: "This QR code belongs to a different customer." };
        }
        if (verified.expectedClaimId && (verified.claimId !== verified.expectedClaimId || row.claim_id !== verified.expectedClaimId)) {
          return { error: 409, message: "This QR code does not belong to the selected customer offer." };
        }
        if (row.claim_status === "claimed") {
          return { alreadyRedeemed: true, claim: buildQrClaimPreview(row) };
        }
        if (row.claim_status !== "unlocked") {
          return { error: 409, message: "This offer claim is not in an unlocked state." };
        }

        if (mobileDigits) {
          const duplicateClaimed = await tx.queryOne(`
            SELECT claim_id, game_session_id, player_id, full_name, mobile_number,
                   verified_score, offer_id, offer_title, offer_badge, offer_message,
                   offer_condition, discount_percent, min_order_value, claim_status,
                   created_at, redeemed_at
            FROM offer_claims
            WHERE claim_status = 'claimed' AND offer_id = $1
              AND regexp_replace(mobile_number, '[^0-9]', '', 'g') = $2
            ORDER BY redeemed_at DESC NULLS LAST, created_at DESC
            LIMIT 1
          `, [row.offer_id, mobileDigits]);
          if (duplicateClaimed) {
            return { alreadyRedeemed: true, duplicateOfferClaimed: true, claim: buildQrClaimPreview(duplicateClaimed) };
          }
        }

        const nowIso = new Date().toISOString();
        const updated = await tx.queryOne(`
          UPDATE offer_claims
          SET claim_status = 'claimed', redeemed_at = $3
          WHERE claim_id = $1 AND game_session_id = $2 AND claim_status = 'unlocked'
          RETURNING claim_id, game_session_id, player_id, full_name, mobile_number,
                    verified_score, offer_id, offer_title, offer_badge, offer_message,
                    offer_condition, discount_percent, min_order_value, claim_status,
                    created_at, redeemed_at
        `, [verified.claimId, verified.gameSessionId, nowIso]);

        if (!updated) {
          const current = await tx.queryOne(`
            SELECT claim_id, game_session_id, player_id, full_name, mobile_number,
                   verified_score, offer_id, offer_title, offer_badge, offer_message,
                   offer_condition, discount_percent, min_order_value, claim_status,
                   created_at, redeemed_at
            FROM offer_claims
            WHERE claim_id = $1 AND game_session_id = $2
          `, [verified.claimId, verified.gameSessionId]);
          if (current && current.claim_status === "claimed") {
            return { alreadyRedeemed: true, claim: buildQrClaimPreview(current) };
          }
          return { error: 409, message: "This claim could not be redeemed." };
        }

        return { redeemed: true, alreadyRedeemed: false, claim: buildQrClaimPreview(updated) };
      });

      if (result.error) {
        return sendJson(res, result.error, { success: false, message: result.message });
      }
      return sendJson(res, 200, {
        success: true,
        alreadyRedeemed: Boolean(result.alreadyRedeemed),
        duplicateOfferClaimed: Boolean(result.duplicateOfferClaimed),
        claim: result.claim
      }, { "Cache-Control": "no-store" });
    } catch (err) {
      if (err && err.code === "23505") {
        return sendJson(res, 409, { success: false, message: "This offer has already been redeemed for this mobile number." });
      }
      console.error("QR offer redemption failed.");
      return sendJson(res, 500, { success: false, message: "Could not complete QR redemption. Please try again." });
    }
  }

  // -------------------------------------------------------------------------
  // 8. ADMIN API: GET /api/admin/analytics/events (Filterable Event History)
  // -------------------------------------------------------------------------
  if (pathname === "/api/admin/analytics/events" && method === "GET") {
    if (!(await checkAdminAuth(req))) {
      return sendJson(res, 401, { success: false, message: "Unauthorized. Admin authentication required." });
    }

    try {
      const eventType = parsedUrl.searchParams.get("eventType") || "";
      const search = parsedUrl.searchParams.get("search") || "";
      const limit = Math.min(100, parseInt(parsedUrl.searchParams.get("limit") || "50", 10));

      let sql = "SELECT id, player_id, session_id, event_name, event_metadata, created_at FROM analytics_events WHERE 1=1";
      const params = [];
      let paramIdx = 1;

      if (eventType) {
        sql += ` AND event_name = $${paramIdx++}`;
        params.push(eventType);
      }
      if (search) {
        sql += ` AND (player_id LIKE $${paramIdx} OR session_id LIKE $${paramIdx + 1})`;
        params.push(`%${search}%`, `%${search}%`);
        paramIdx += 2;
      }

      sql += ` ORDER BY created_at DESC LIMIT $${paramIdx}`;
      params.push(limit);

      const rows = await db.query(sql, params);
      return sendJson(res, 200, { success: true, events: rows });
    } catch (err) {
      return sendJson(res, 500, { success: false, message: "Error fetching events history" });
    }
  }

  // -------------------------------------------------------------------------
  // 9. ADMIN API: GET /api/admin/analytics/player/:playerId (Timeline)
  // -------------------------------------------------------------------------
  if (pathname.startsWith("/api/admin/analytics/player/") && method === "GET") {
    if (!(await checkAdminAuth(req))) {
      return sendJson(res, 401, { success: false, message: "Unauthorized. Admin authentication required." });
    }

    try {
      const pid = pathname.substring("/api/admin/analytics/player/".length).trim();
      const rows = await db.query(`
        SELECT id, session_id, event_name, event_metadata, created_at
        FROM analytics_events
        WHERE player_id = $1
        ORDER BY created_at DESC
        LIMIT 100
      `, [pid]);

      return sendJson(res, 200, { success: true, events: rows });
    } catch (err) {
      return sendJson(res, 500, { success: false, message: "Error fetching player timeline" });
    }
  }

  // -------------------------------------------------------------------------
  // 10. ADMIN DASHBOARD & QR SCANNER: GET /admin/game-analytics, GET /admin/scanner
  // -------------------------------------------------------------------------
  if ((pathname === "/admin/game-analytics" || pathname === "/admin/game-analytics/") && method === "GET") {
    return serveAdminDashboardHtml(res);
  }

  if ((pathname === "/admin/scanner" || pathname === "/admin/scanner/") && method === "GET") {
    return serveAdminScannerHtml(res);
  }

  // -------------------------------------------------------------------------
  // 11. STATIC FILE SERVING
  // -------------------------------------------------------------------------
  const requestedFile = pathname === "/" ? "/index.html" : pathname;
  if (!isPublicStaticPath(requestedFile)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" });
    res.end("404 Not Found");
    return;
  }
  const filePath = path.join(__dirname, requestedFile);

  serveStaticFile(req, res, filePath);
}

const server = http.createServer(handleRequest);

// Start server when run directly or in non-serverless test/dev environments
if (require.main === module || (!process.env.NETLIFY && !process.env.VERCEL && !process.env.AWS_LAMBDA_FUNCTION_NAME && !process.env.SERVERLESS)) {
  dbReadyPromise.then(() => {
    server.listen(PORT, () => {
      console.log(`MOZON "Bucket Catch The Broast" Server listening on http://localhost:${PORT}`);
      console.log(`Admin Game Analytics Dashboard: http://localhost:${PORT}/admin/game-analytics`);
      console.log("Database backend: Neon PostgreSQL");
    });
  }).catch(error => {
    const message = error && error.message ? error.message : "Neon PostgreSQL initialization failed.";
    console.error(`FATAL: ${message} Server did not start.`);
    process.exitCode = 1;
  });
}

module.exports = server;
module.exports.server = server;
module.exports.handleRequest = handleRequest;
module.exports.dbReadyPromise = dbReadyPromise;
module.exports.isLoopbackAddress = isLoopbackAddress;
module.exports.isHttpsRequest = isHttpsRequest;
module.exports.isSameOriginRequest = isSameOriginRequest;
module.exports.adminSessionCookie = adminSessionCookie;
module.exports.playerSessionCookie = playerSessionCookie;
