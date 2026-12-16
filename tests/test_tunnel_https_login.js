/**
 * Tests for Cloudflare HTTPS tunnel admin login & proxy-aware same-origin / Secure cookie logic.
 * Runs against an isolated in-memory db mock (never touches .env DATABASE_URL).
 */
const assert = require("node:assert/strict");
const http = require("node:http");

process.env.NODE_ENV = "test";
process.env.SERVERLESS = "1";
process.env.ADMIN_PASSWORD = "test-admin-password-123";
process.env.QR_SIGNING_SECRET = "test-qr-signing-secret-32-chars-minimum";

const dbPath = require.resolve("../db");
const adminSessions = new Map();
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    init: async () => {},
    query: async (sql, params = []) => {
      const s = sql.replace(/\s+/g, " ").trim();
      if (s.startsWith("DELETE FROM admin_sessions WHERE expires_at <=")) {
        for (const [k, v] of adminSessions.entries()) {
          if (v.expires_at <= params[0]) adminSessions.delete(k);
        }
        return [];
      }
      if (s.startsWith("INSERT INTO admin_sessions")) {
        adminSessions.set(params[0], { session_token: params[0], created_at: params[1], expires_at: params[2] });
        return [];
      }
      if (s.startsWith("SELECT expires_at FROM admin_sessions")) {
        const row = adminSessions.get(params[0]);
        return row && row.expires_at > params[1] ? [{ expires_at: row.expires_at }] : [];
      }
      return [];
    },
    queryOne: async (sql, params = []) => {
      const s = sql.replace(/\s+/g, " ").trim();
      if (s.startsWith("SELECT expires_at FROM admin_sessions")) {
        const row = adminSessions.get(params[0]);
        return row && row.expires_at > params[1] ? { expires_at: row.expires_at } : null;
      }
      return null;
    },
    transaction: async (cb) => cb({ query: async () => [], queryOne: async () => null }),
    isNeon: () => true,
    getActiveEngine: () => "mock-postgresql"
  }
};

const server = require("../server");
const {
  isLoopbackAddress,
  isHttpsRequest,
  isSameOriginRequest,
  adminSessionCookie,
  playerSessionCookie
} = server;

function postLogin({ host, origin, forwardedProto, password = process.env.ADMIN_PASSWORD }) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => server.handleRequest(req, res));
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      const body = JSON.stringify({ password });
      const headers = {
        "Host": host || `127.0.0.1:${port}`,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body)
      };
      if (origin !== undefined) headers["Origin"] = origin === "AUTO_HTTP" ? `http://127.0.0.1:${port}` : origin;
      if (forwardedProto) headers["X-Forwarded-Proto"] = forwardedProto;

      const req = http.request({ hostname: "127.0.0.1", port, path: "/api/admin/login", method: "POST", headers }, (res) => {
        let raw = "";
        res.on("data", (c) => { raw += c; });
        res.on("end", () => {
          srv.close();
          let json = null;
          try { json = JSON.parse(raw); } catch (_) {}
          resolve({ status: res.statusCode, headers: res.headers, json });
        });
      });
      req.on("error", (err) => { srv.close(); reject(err); });
      req.write(body);
      req.end();
    });
  });
}

function getSession(cookie) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => server.handleRequest(req, res));
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      const req = http.request({
        hostname: "127.0.0.1",
        port,
        path: "/api/admin/session",
        method: "GET",
        headers: { "Host": `127.0.0.1:${port}`, "Cookie": cookie }
      }, (res) => {
        let raw = "";
        res.on("data", (c) => { raw += c; });
        res.on("end", () => {
          srv.close();
          resolve({ status: res.statusCode, json: JSON.parse(raw) });
        });
      });
      req.on("error", (err) => { srv.close(); reject(err); });
      req.end();
    });
  });
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

(async () => {
  await server.dbReadyPromise;
  console.log("Cloudflare HTTPS tunnel admin login");

  await test("1. Loopback helper recognizes only loopback addresses", () => {
    assert.equal(isLoopbackAddress("127.0.0.1"), true);
    assert.equal(isLoopbackAddress("::1"), true);
    assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
    assert.equal(isLoopbackAddress("192.168.1.57"), false);
    assert.equal(isLoopbackAddress("203.0.113.10"), false);
  });

  await test("2. Non-loopback X-Forwarded-Proto: https is NOT trusted", () => {
    const remoteReq = {
      socket: { remoteAddress: "192.168.1.57", encrypted: false },
      headers: {
        "host": "evil.trycloudflare.com",
        "origin": "https://evil.trycloudflare.com",
        "x-forwarded-proto": "https"
      }
    };
    assert.equal(isHttpsRequest(remoteReq), false);
    assert.equal(isSameOriginRequest(remoteReq), false);
    assert.equal(adminSessionCookie("abc", 60, remoteReq).includes("Secure"), false);
  });

  await test("3. Loopback X-Forwarded-Proto (including comma-separated) IS trusted as HTTPS", () => {
    const tunnelReq = {
      socket: { remoteAddress: "::ffff:127.0.0.1", encrypted: false },
      headers: {
        "host": "demo.trycloudflare.com",
        "origin": "https://demo.trycloudflare.com",
        "x-forwarded-proto": "https, http"
      }
    };
    assert.equal(isHttpsRequest(tunnelReq), true);
    assert.equal(isSameOriginRequest(tunnelReq), true);
    assert.ok(adminSessionCookie("abc", 60, tunnelReq).includes("Secure"));
    assert.ok(playerSessionCookie("abc", 60, tunnelReq).includes("Secure"));
  });

  await test("4. Local HTTP login continues working without Secure flag", async () => {
    const res = await postLogin({ origin: "AUTO_HTTP" });
    assert.equal(res.status, 200);
    assert.equal(res.json.success, true);
    const setCookie = res.headers["set-cookie"][0];
    assert.ok(setCookie.includes("HttpOnly") && setCookie.includes("SameSite=Strict"));
    assert.equal(setCookie.includes("Secure"), false);
  });

  await test("5. Local Cloudflare HTTPS tunnel login succeeds, sets Secure cookie, and validates session", async () => {
    const res = await postLogin({
      host: "mozon-demo.trycloudflare.com",
      origin: "https://mozon-demo.trycloudflare.com",
      forwardedProto: "https"
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.success, true);
    const setCookie = res.headers["set-cookie"][0];
    assert.ok(setCookie.includes("HttpOnly") && setCookie.includes("SameSite=Strict") && setCookie.includes("Secure"));
    const cookiePair = setCookie.split(";")[0];
    const sess = await getSession(cookiePair);
    assert.equal(sess.status, 200);
    assert.equal(sess.json.authenticated, true);
  });

  await test("6. Incorrect Origin is rejected with 403", async () => {
    const res = await postLogin({
      host: "mozon-demo.trycloudflare.com",
      origin: "https://attacker.example.com",
      forwardedProto: "https"
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.success, false);
  });

  console.log(`\n${passed} tunnel HTTPS login tests passed`);
  process.exit(0);
})().catch((err) => {
  console.error("Test failure:", err);
  process.exit(1);
});
