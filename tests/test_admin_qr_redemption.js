/**
 * Integration tests for Admin QR preview & atomic redemption APIs:
 *   POST /api/admin/offers/qr/preview
 *   POST /api/admin/offers/qr/redeem
 *
 * Uses TEST_DATABASE_URL when configured, or an isolated in-memory transactional
 * PostgreSQL mock when TEST_DATABASE_URL is not set (never touches .env DATABASE_URL).
 */
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");

const USE_PG = Boolean(process.env.TEST_DATABASE_URL);
if (USE_PG) {
  require("./require_test_database");
} else {
  process.env.NODE_ENV = "test";
}

process.env.SERVERLESS = "1";
process.env.QR_SIGNING_SECRET = "test-qr-signing-secret-32-chars-minimum";
process.env.ADMIN_PASSWORD = "test-admin-password-secure";

const ADMIN_TOKEN = crypto.randomBytes(32).toString("hex");
const ADMIN_TOKEN_HASH = crypto.createHash("sha256").update(ADMIN_TOKEN).digest("hex");

// In-memory transactional mock for db.js when TEST_DATABASE_URL is absent
function installMockDb() {
  const dbPath = require.resolve("../db");
  const claims = new Map();
  const adminSessions = new Map([
    [ADMIN_TOKEN_HASH, { session_token: ADMIN_TOKEN_HASH, expires_at: new Date(Date.now() + 3600_000).toISOString() }]
  ]);
  let lockChain = Promise.resolve();

  function cloneRow(r) {
    return r ? { ...r } : null;
  }

  function execQuery(sql, params, state) {
    const s = sql.replace(/\s+/g, " ").trim();
    if (s.startsWith("SELECT expires_at FROM admin_sessions")) {
      const row = state.adminSessions.get(params[0]);
      if (row && row.expires_at > params[1]) return [{ expires_at: row.expires_at }];
      return [];
    }
    if (s.startsWith("SELECT pg_advisory_xact_lock")) {
      return [{}];
    }
    if (s.startsWith("SELECT mobile_number FROM offer_claims WHERE claim_id = $1 AND game_session_id = $2")) {
      const r = state.claims.get(params[0]);
      return r && r.game_session_id === params[1] ? [{ mobile_number: r.mobile_number }] : [];
    }
    if (s.includes("FROM offer_claims WHERE claim_id = $1 AND game_session_id = $2")) {
      const r = state.claims.get(params[0]);
      return r && r.game_session_id === params[1] ? [cloneRow(r)] : [];
    }
    if (s.includes("WHERE claim_status = 'claimed' AND offer_id = $1")) {
      const offerId = params[0];
      const mob = params[1];
      for (const r of state.claims.values()) {
        if (r.claim_status === "claimed" && r.offer_id === offerId && r.mobile_number.replace(/\D/g, "") === mob) {
          return [cloneRow(r)];
        }
      }
      return [];
    }
    if (s.startsWith("UPDATE offer_claims SET claim_status = 'claimed', redeemed_at = $3 WHERE claim_id = $1 AND game_session_id = $2 AND claim_status = 'unlocked'")) {
      const r = state.claims.get(params[0]);
      if (!r || r.game_session_id !== params[1] || r.claim_status !== "unlocked") return [];
      r.claim_status = "claimed";
      r.redeemed_at = params[2];
      return [cloneRow(r)];
    }
    return [];
  }

  const mockDb = {
    init: async () => {},
    query: async (sql, params = []) => execQuery(sql, params, { claims, adminSessions }),
    queryOne: async (sql, params = []) => {
      const rows = execQuery(sql, params, { claims, adminSessions });
      return rows.length ? rows[0] : null;
    },
    transaction: async (cb) => {
      const run = lockChain.then(async () => {
        const snapshot = new Map([...claims.entries()].map(([k, v]) => [k, { ...v }]));
        const txState = { claims: snapshot, adminSessions };
        const tx = {
          query: async (sql, params = []) => execQuery(sql, params, txState),
          queryOne: async (sql, params = []) => {
            const rows = execQuery(sql, params, txState);
            return rows.length ? rows[0] : null;
          }
        };
        const out = await cb(tx);
        claims.clear();
        for (const [k, v] of snapshot.entries()) claims.set(k, v);
        return out;
      });
      lockChain = run.catch(() => {});
      return run;
    },
    isNeon: () => true,
    getActiveEngine: () => "mock-postgresql",
    __seedClaim: (row) => claims.set(row.claim_id, { ...row }),
    __getClaim: (claimId) => cloneRow(claims.get(claimId))
  };

  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };
  return mockDb;
}

const mockDb = USE_PG ? null : installMockDb();
const { createQrRedemptionToken } = require("../qr_token");
const server = require("../server");
const db = require("../db");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

function invokeRoute(method, urlPath, bodyObj, { origin = "http://localhost:3099", cookie = `soofi_admin_session=${ADMIN_TOKEN}` } = {}) {
  return new Promise((resolve, reject) => {
    const serverInst = http.createServer((req, res) => server.handleRequest(req, res));
    serverInst.listen(0, "127.0.0.1", () => {
      const { port } = serverInst.address();
      const payload = bodyObj !== undefined ? JSON.stringify(bodyObj) : "";
      const req = http.request({
        hostname: "127.0.0.1",
        port,
        path: urlPath,
        method,
        headers: {
          "Host": "localhost:" + port,
          ...(origin ? { "Origin": origin.replace(":3099", ":" + port) } : {}),
          ...(cookie ? { "Cookie": cookie } : {}),
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload)
        }
      }, (res) => {
        let raw = "";
        res.on("data", (c) => { raw += c; });
        res.on("end", () => {
          serverInst.close();
          let json = null;
          try { json = JSON.parse(raw); } catch (_) {}
          resolve({ status: res.statusCode, json, raw });
        });
      });
      req.on("error", (err) => { serverInst.close(); reject(err); });
      if (payload) req.write(payload);
      req.end();
    });
  });
}

(async () => {
  await server.dbReadyPromise;

  const claimId = `claim_qr_${Date.now()}`;
  const gameSessionId = `sess_qr_${Date.now()}`;
  const playerId = `player_qr_${Date.now()}`;
  const createdAt = new Date().toISOString();

  if (USE_PG) {
    await db.query(
      "INSERT INTO admin_sessions (session_token, created_at, expires_at) VALUES ($1, $2, $3)",
      [ADMIN_TOKEN_HASH, createdAt, new Date(Date.now() + 3600_000).toISOString()]
    );
    await db.query(
      "INSERT INTO players (player_id, display_name, profile_name, highest_score, total_games, created_at, updated_at) VALUES ($1, 'QR Test', 'QR Test', 120, 1, $2, $2)",
      [playerId, createdAt]
    );
    await db.query(
      "INSERT INTO leaderboard (game_session_id, player_id, display_name, score, food_caught, missed_count, duration_seconds, assigned_offer_id, submitted_at) VALUES ($1, $2, 'QR Test', 120, 80, 1, 60, 'offer-10-off', $3)",
      [gameSessionId, playerId, createdAt]
    );
    await db.query(
      `INSERT INTO offer_claims (
        claim_id, game_session_id, player_id, full_name, mobile_number, email,
        verified_score, offer_id, offer_title, offer_badge, offer_message, offer_condition,
        discount_percent, min_order_value, claim_status, created_at
      ) VALUES ($1, $2, $3, 'QR Test', '+919876543210', NULL, 120, 'offer-10-off', 'CONGRATULATIONS!', 'YOU WON', 'YOU WON 10% OFF YOUR BILL', '', 10, 0, 'unlocked', $4)`,
      [claimId, gameSessionId, playerId, createdAt]
    );
  } else {
    mockDb.__seedClaim({
      claim_id: claimId,
      game_session_id: gameSessionId,
      player_id: playerId,
      full_name: "QR Test",
      mobile_number: "+919876543210",
      verified_score: 120,
      offer_id: "offer-10-off",
      offer_title: "CONGRATULATIONS!",
      offer_badge: "YOU WON",
      offer_message: "YOU WON 10% OFF YOUR BILL",
      offer_condition: "",
      discount_percent: 10,
      min_order_value: 0,
      claim_status: "unlocked",
      created_at: createdAt,
      redeemed_at: null
    });
  }

  const validToken = createQrRedemptionToken(claimId, gameSessionId, process.env.QR_SIGNING_SECRET);

  console.log("Admin QR verification & redemption APIs");

  await test("1. Valid token preview returns customer & offer without modifying DB", async () => {
    const res = await invokeRoute("POST", "/api/admin/offers/qr/preview", { qrToken: validToken });
    assert.equal(res.status, 200);
    assert.equal(res.json.success, true);
    assert.equal(res.json.alreadyRedeemed, false);
    assert.equal(res.json.claim.claimId, claimId);
    assert.equal(res.json.claim.customerName, "QR Test");
    assert.equal(res.json.claim.mobileNumber, "+91 ••••••3210");
    assert.equal(res.json.claim.offerTitle, "10% OFF");
    assert.equal(res.json.claim.claimStatus, "unlocked");
  });

  await test("2. Invalid token is rejected with 400", async () => {
    const res = await invokeRoute("POST", "/api/admin/offers/qr/preview", { qrToken: "not-a-valid-token" });
    assert.equal(res.status, 400);
    assert.equal(res.json.success, false);
  });

  await test("3. Tampered token is rejected with 400 on preview and redeem", async () => {
    const [prefix, payloadB64, sigB64] = validToken.split(".");
    const badSig = sigB64.slice(0, -2) + (sigB64.endsWith("AA") ? "BB" : "AA");
    const tampered = `${prefix}.${payloadB64}.${badSig}`;
    const r1 = await invokeRoute("POST", "/api/admin/offers/qr/preview", { qrToken: tampered });
    const r2 = await invokeRoute("POST", "/api/admin/offers/qr/redeem", { qrToken: tampered });
    assert.equal(r1.status, 400);
    assert.equal(r2.status, 400);
  });

  await test("4. Token referencing nonexistent claim returns 404", async () => {
    const missingToken = createQrRedemptionToken("claim_missing", "sess_missing", process.env.QR_SIGNING_SECRET);
    const r1 = await invokeRoute("POST", "/api/admin/offers/qr/preview", { qrToken: missingToken });
    const r2 = await invokeRoute("POST", "/api/admin/offers/qr/redeem", { qrToken: missingToken });
    assert.equal(r1.status, 404);
    assert.equal(r2.status, 404);
  });

  await test("5. Unauthenticated admin requests are rejected with 401", async () => {
    const r1 = await invokeRoute("POST", "/api/admin/offers/qr/preview", { qrToken: validToken }, { cookie: "" });
    const r2 = await invokeRoute("POST", "/api/admin/offers/qr/redeem", { qrToken: validToken }, { cookie: "" });
    assert.equal(r1.status, 401);
    assert.equal(r2.status, 401);
  });

  await test("5b. QR belonging to a different expectedCustomerId is rejected with 409 without redeeming", async () => {
    const otherMobile = "919999999999";
    const r1 = await invokeRoute("POST", "/api/admin/offers/qr/preview", {
      qrToken: validToken,
      expectedCustomerId: otherMobile
    });
    const r2 = await invokeRoute("POST", "/api/admin/offers/qr/redeem", {
      qrToken: validToken,
      expectedCustomerId: otherMobile
    });
    assert.equal(r1.status, 409);
    assert.equal(r2.status, 409);
    assert.equal(r1.json.success, false);
    assert.equal(r2.json.success, false);
  });

  await test("5c. Correct customer but different expectedClaimId is rejected with 409 without redeeming", async () => {
    const otherClaimId = "claim_different_offer_row";
    const r1 = await invokeRoute("POST", "/api/admin/offers/qr/preview", {
      qrToken: validToken,
      expectedCustomerId: "919876543210",
      expectedClaimId: otherClaimId
    });
    const r2 = await invokeRoute("POST", "/api/admin/offers/qr/redeem", {
      qrToken: validToken,
      expectedCustomerId: "919876543210",
      expectedClaimId: otherClaimId
    });
    assert.equal(r1.status, 409);
    assert.equal(r2.status, 409);
    assert.equal(r1.json.message, "This QR code does not belong to the selected customer offer.");
    assert.equal(r2.json.message, "This QR code does not belong to the selected customer offer.");
  });

  let firstRedeemedAt = null;
  await test("6. Two simultaneous redemption attempts (with matching expectedCustomerId & expectedClaimId) redeem exactly once", async () => {
    const [a, b] = await Promise.all([
      invokeRoute("POST", "/api/admin/offers/qr/redeem", { qrToken: validToken, expectedCustomerId: "919876543210", expectedClaimId: claimId }),
      invokeRoute("POST", "/api/admin/offers/qr/redeem", { qrToken: validToken, expectedCustomerId: "919876543210", expectedClaimId: claimId })
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    const freshCount = [a, b].filter((r) => r.json.alreadyRedeemed === false).length;
    const alreadyCount = [a, b].filter((r) => r.json.alreadyRedeemed === true).length;
    assert.equal(freshCount, 1);
    assert.equal(alreadyCount, 1);
    firstRedeemedAt = a.json.claim.redeemedAt;
    assert.ok(firstRedeemedAt);
    assert.equal(b.json.claim.redeemedAt, firstRedeemedAt);
    assert.equal(a.json.claim.claimStatus, "claimed");
  });

  await test("7. Repeat redemption and preview report already redeemed and preserve redeemedAt", async () => {
    const prev = await invokeRoute("POST", "/api/admin/offers/qr/preview", { qrToken: validToken });
    assert.equal(prev.status, 200);
    assert.equal(prev.json.alreadyRedeemed, true);
    assert.equal(prev.json.claim.claimStatus, "claimed");

    const rep = await invokeRoute("POST", "/api/admin/offers/qr/redeem", { qrToken: validToken });
    assert.equal(rep.status, 200);
    assert.equal(rep.json.alreadyRedeemed, true);
    assert.equal(rep.json.claim.redeemedAt, firstRedeemedAt);
  });

  if (USE_PG) {
    await db.query("DELETE FROM offer_claims WHERE claim_id = $1", [claimId]);
    await db.query("DELETE FROM leaderboard WHERE game_session_id = $1", [gameSessionId]);
    await db.query("DELETE FROM players WHERE player_id = $1", [playerId]);
    await db.query("DELETE FROM admin_sessions WHERE session_token = $1", [ADMIN_TOKEN_HASH]);
  }

  console.log(`\n${passed} admin QR redemption tests passed`);
  process.exit(0);
})().catch((err) => {
  console.error("Test failure:", err);
  process.exit(1);
});
