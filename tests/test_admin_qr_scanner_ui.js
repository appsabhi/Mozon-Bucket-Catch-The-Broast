/**
 * Integration & UI verification tests for Step 4: Admin Dashboard QR Scanner & Redemption UI.
 * Extracts and syntax-checks the embedded admin dashboard <script> and verifies all scanner/redemption hooks.
 */
const assert = require("node:assert/strict");
const http = require("node:http");

process.env.NODE_ENV = "test";
process.env.SERVERLESS = "1";
process.env.QR_SIGNING_SECRET = "test-qr-signing-secret-32-chars-minimum";
process.env.ADMIN_PASSWORD = "test-admin-password-secure";
process.env.SCANNER_PASSCODE = "test-scanner-pass-2026";

const adminSessions = new Map();
// Stub db.js with minimal in-memory mock for admin_sessions so server.js loads without touching production DB
const dbPath = require.resolve("../db");
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    init: async () => {},
    query: async (sql, params = []) => {
      if (String(sql).includes("INSERT INTO admin_sessions")) {
        adminSessions.set(params[0], { token_hash: params[0], expires_at: params[1] });
      } else if (String(sql).includes("DELETE FROM admin_sessions")) {
        adminSessions.delete(params[0]);
      }
      return [];
    },
    queryOne: async (sql, params = []) => {
      if (String(sql).includes("FROM admin_sessions")) {
        return adminSessions.get(params[0]) || null;
      }
      return null;
    },
    transaction: async (cb) => cb({ query: async () => [], queryOne: async () => null }),
    isNeon: () => true,
    getActiveEngine: () => "mock-postgresql"
  }
};

const server = require("../server");

function requestRoute({ method = "GET", path = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => server.handleRequest(req, res));
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      const payload = body ? JSON.stringify(body) : null;
      const req = http.request({
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...(payload ? {
            Origin: `http://127.0.0.1:${port}`,
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload)
          } : {}),
          ...headers
        }
      }, (res) => {
        let html = "";
        res.on("data", (c) => { html += c; });
        res.on("end", () => {
          srv.close();
          resolve({ status: res.statusCode, headers: res.headers, html });
        });
      });
      req.on("error", (err) => { srv.close(); reject(err); });
      if (payload) req.write(payload);
      req.end();
    });
  });
}

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

(async () => {
  await server.dbReadyPromise;
  const dashRes = await requestRoute({ path: "/admin/game-analytics" });
  assert.equal(dashRes.status, 200);
  const dashHtml = dashRes.html;

  console.log("Admin Dashboard & /admin/scanner QR Scanner UI");

  test("main dashboard removes all SCAN QR buttons and scanning functionality", () => {
    assert.ok(!dashHtml.includes('id="open-qr-scanner-btn"'));
    assert.ok(!dashHtml.includes("SCAN CUSTOMER QR"));
    assert.ok(!dashHtml.includes("data-claim-customer"));
    assert.ok(!dashHtml.includes('id="qr-scanner-modal"'));
    assert.ok(!dashHtml.includes("startQrCamera"));
    assert.ok(!dashHtml.includes("handleUsbScannerKeydown"));
    assert.ok(!dashHtml.includes("qr-row-scan-btn"));
    assert.ok(!dashHtml.includes("data-scan-customer"));
    assert.ok(!dashHtml.includes("data-scan-claim"));
    assert.ok(!dashHtml.includes("SCAN QR"));
    assert.ok(dashHtml.includes('id="scan-me-nav-btn"'));
    assert.ok(dashHtml.includes('href="/admin/scanner"'));
    assert.ok(dashHtml.includes("SCAN ME"));
    assert.ok(dashHtml.includes("getSafeAdminNextUrl"));
    const dashScripts = [...dashHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
    const dashInline = dashScripts.map((m) => m[1]).find((s) => s.includes("loadCustomerOffers"));
    assert.ok(dashInline, "Expected inline admin dashboard script");
    new Function(dashInline);
  });

  const directScannerRes = await requestRoute({
    path: "/admin/scanner?customerId=42&claimId=99"
  });
  test("GET /admin/scanner opens scanner page directly with admin sign-in card", () => {
    assert.equal(directScannerRes.status, 200);
    assert.equal(directScannerRes.headers["cache-control"], "no-store");
    assert.ok(directScannerRes.html.includes('id="scanner-auth-card"'));
    assert.ok(directScannerRes.html.includes("/api/admin/login"));
    assert.ok(directScannerRes.html.includes('id="qr-video"'));
  });

  const unauthSessionRes = await requestRoute({ path: "/api/scanner/session" });
  test("unauthenticated GET /api/scanner/session reports authorized: false", () => {
    assert.equal(unauthSessionRes.status, 200);
    const parsed = JSON.parse(unauthSessionRes.html);
    assert.equal(parsed.authorized, false);
  });

  const badScannerAuthRes = await requestRoute({
    method: "POST",
    path: "/api/scanner/auth",
    body: { passcode: "wrong-passcode" }
  });
  test("POST /api/scanner/auth rejects invalid passcode with 401", () => {
    assert.equal(badScannerAuthRes.status, 401);
  });

  const unauthQrPreviewRes = await requestRoute({
    method: "POST",
    path: "/api/admin/offers/qr/preview",
    body: { qrToken: "mozon1.abc.def" }
  });
  test("POST /api/admin/offers/qr/preview without auth still returns 401", () => {
    assert.equal(unauthQrPreviewRes.status, 401);
  });

  const goodScannerAuthRes = await requestRoute({
    method: "POST",
    path: "/api/scanner/auth",
    body: { passcode: process.env.SCANNER_PASSCODE }
  });
  assert.equal(goodScannerAuthRes.status, 200);
  const scannerCookies = goodScannerAuthRes.headers["set-cookie"] || [];
  const scannerCookie = scannerCookies.map((c) => c.split(";")[0]).find((c) => c.startsWith("soofi_scanner_session="));
  assert.ok(scannerCookie, "Expected soofi_scanner_session cookie");

  const scannerCustomersRes = await requestRoute({
    path: "/api/admin/offers/customers",
    headers: { Cookie: scannerCookie }
  });
  test("scanner session cookie cannot access main admin dashboard APIs (returns 401)", () => {
    assert.equal(scannerCustomersRes.status, 401);
  });

  const scannerQrPreviewRes = await requestRoute({
    method: "POST",
    path: "/api/admin/offers/qr/preview",
    headers: { Cookie: scannerCookie },
    body: { qrToken: "mozon1.invalid.token" }
  });
  test("scanner session cookie authorizes QR preview endpoint (passes 401 gate)", () => {
    assert.equal(scannerQrPreviewRes.status, 400);
  });

  const scannerLogoutRes = await requestRoute({
    method: "POST",
    path: "/api/scanner/logout",
    headers: { Cookie: scannerCookie },
    body: {}
  });
  test("POST /api/scanner/logout clears scanner session cookie", () => {
    assert.equal(scannerLogoutRes.status, 200);
    const cleared = (scannerLogoutRes.headers["set-cookie"] || []).join(";");
    assert.ok(cleared.includes("soofi_scanner_session=;") || cleared.includes("Max-Age=0"));
  });

  const html = directScannerRes.html;

  test("/admin/scanner renders camera, preview card, scanner auth card, and valid JS", () => {
    assert.ok(html.includes("MOZON QR Scanner"));
    assert.ok(html.includes('href="/admin/game-analytics"'));
    assert.ok(html.includes('id="scanner-auth-card"'));
    assert.ok(html.includes('id="scanner-pass-input"'));
    assert.ok(html.includes('id="scanner-unlock-btn"'));
    assert.ok(!html.includes('id="lock-scanner-btn"'));
    assert.ok(!html.includes("Enter the staff scanner passcode to authorize QR verification and offer redemption."));
    assert.ok(html.includes('id="qr-video"'));
    assert.ok(html.includes('id="qr-preview-card"'));
    assert.ok(html.includes('id="preview-customer-name"'));
    assert.ok(html.includes('id="preview-offer-title"'));
    assert.ok(!html.includes('id="qr-manual-form"'));
    assert.ok(!html.includes('id="qr-manual-input"'));
    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
    const inlineScript = scripts.map((m) => m[1]).find((s) => s.includes("previewQrToken"));
    assert.ok(inlineScript, "Expected inline admin scanner script");
    new Function(inlineScript);
  });

  test("scanner stops camera tracks on detection, visibilitychange, and pagehide", () => {
    assert.ok(html.includes("track.stop()"));
    assert.ok(html.includes("stopQrCamera();"));
    assert.ok(html.includes('document.addEventListener("visibilitychange"'));
    assert.ok(html.includes('window.addEventListener("pagehide", stopQrCamera)'));
    assert.ok(html.includes("NotAllowedError"));
  });

  test("scanner retains selectedQrCustomer, rejects mismatched QR, and requires confirmation", () => {
    assert.ok(html.includes("raw !== lastScannedQrToken"));
    assert.ok(html.includes("selectedQrCustomer"));
    assert.ok(html.includes("expectedCustomerId: selectedQrCustomer.customerId"));
    assert.ok(html.includes("expectedClaimId: selectedQrCustomer.claimId"));
    assert.ok(html.includes("This QR code belongs to a different customer."));
    assert.ok(html.includes("This QR code does not belong to the selected customer offer."));
    assert.ok(html.includes("/api/admin/offers/qr/preview"));
    assert.ok(html.includes("/api/admin/offers/qr/redeem"));
    assert.ok(html.includes("window.SoofiPopup.confirm"));
    assert.ok(html.includes('[data-popup-key="qr-redeem-confirm"] .sm-popup'));
    assert.ok(html.includes("Confirm Offer Redemption"));
    assert.ok(html.includes("Are you sure you want to mark this offer as claimed?"));
    assert.ok(html.includes("CONFIRM REDEMPTION"));
    assert.ok(html.includes("CANCEL"));
    assert.ok(html.includes("OFFER SUCCESSFULLY REDEEMED"));
    assert.ok(html.includes("ALREADY REDEEMED"));
    assert.ok(html.includes("showQrSuccessPopup(data.claim)"));
    assert.ok(html.includes("hideQrPreviewDetails()"));
    assert.ok(html.includes("showQrAlreadyRedeemedPopup(data.claim)"));
  });

  test("scanner distinguishes insecure HTTP, unsupported browser, permission denied, missing camera, and init failure with USB scanner guidance", () => {
    assert.ok(html.includes("window.isSecureContext === false"));
    assert.ok(html.includes("Camera scanning requires a secure HTTPS connection. Open this page using its HTTPS address, or use a wired USB QR scanner."));
    assert.ok(html.includes("Ready for wired USB QR scanner."));
    assert.ok(html.includes("NotFoundError"));
    assert.ok(html.includes("SecurityError"));
    assert.ok(html.includes("handleUsbScannerKeydown"));
  });

  await (async () => {
    const vm = require("node:vm");
    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
    const inlineScript = scripts.map((m) => m[1]).find((s) => s.includes("previewQrToken"));

    const windowListeners = {};
    const elements = {};
    function makeEl(id) {
      if (!elements[id]) {
        const classes = new Set();
        elements[id] = {
          id,
          hidden: false,
          textContent: "",
          innerHTML: "",
          value: "",
          disabled: false,
          style: {},
          dataset: {},
          classList: {
            add: (...c) => c.forEach((x) => classes.add(x)),
            remove: (...c) => c.forEach((x) => classes.delete(x)),
            contains: (c) => classes.has(c)
          },
          addEventListener: () => {},
          querySelectorAll: () => [],
          querySelector: () => null
        };
      }
      return elements[id];
    }

    const fetchCalls = [];
    const confirmCalls = [];
    let fakeNow = 10000;
    const RealDate = Date;
    class FakeDate extends RealDate {
      static now() { return fakeNow; }
    }

    const sandbox = {
      console,
      Math,
      JSON,
      String,
      Number,
      Boolean,
      Array,
      Object,
      Set,
      Promise,
      Date: FakeDate,
      setTimeout: (fn) => { return 1; },
      clearTimeout: () => {},
      URLSearchParams,
      document: {
        activeElement: { tagName: "BODY" },
        hidden: false,
        getElementById: (id) => makeEl(id),
        addEventListener: () => {},
        createElement: (tag) => ({ tagName: tag, textContent: "" }),
        createTextNode: (text) => ({ textContent: text }),
        querySelector: () => null,
        querySelectorAll: () => []
      },
      navigator: {}, // Simulates desktop browser without webcam / mediaDevices
      window: {
        isSecureContext: true,
        location: {
          origin: "http://127.0.0.1:3000",
          href: "http://127.0.0.1:3000/admin/scanner?customerId=42&claimId=99",
          search: "?customerId=42&claimId=99"
        },
        addEventListener: (evt, fn) => {
          windowListeners[evt] = windowListeners[evt] || [];
          windowListeners[evt].push(fn);
        },
        setTimeout: (fn) => 1,
        clearTimeout: () => {},
        SoofiPopup: {
          confirm: async (opts) => { confirmCalls.push(opts); return false; },
          alert: async () => {},
          error: async () => {},
          isNetworkError: () => false
        }
      },
      fetch: async (url, opts) => {
        fetchCalls.push({ url, opts });
        if (url === "/api/scanner/session") {
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true, authorized: true, scannerAuthorized: true, adminAuthorized: false })
          };
        }
        if (url === "/api/admin/overview") {
          return { ok: true, status: 200, json: async () => ({ success: true, totals: {}, summary: {}, recentSessions: [], leaderboard: [] }) };
        }
        if (url.startsWith("/api/admin/offers/customers")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              customers: [{
                customerId: 42,
                claimId: 99,
                name: "Aisha",
                mobileNumber: "+91 98765 43210",
                highestScore: 120,
                offerTitle: "5% OFF",
                claimed: false
              }]
            })
          };
        }
        if (url === "/api/admin/offers/qr/preview") {
          const body = JSON.parse(opts.body);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              alreadyRedeemed: false,
              claim: {
                claimId: 99,
                customerId: 42,
                customerName: "Aisha",
                mobileNumber: "+91 ****3210",
                offerTitle: "5% OFF",
                claimStatus: "unlocked"
              },
              echoedToken: body.qrToken
            })
          };
        }
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      }
    };
    sandbox.window.document = sandbox.document;
    sandbox.window.navigator = sandbox.navigator;

    vm.runInNewContext(inlineScript, sandbox);
    await new Promise((r) => setTimeout(r, 20));

    function sendKey(key, deltaMs = 10) {
      fakeNow += deltaMs;
      let defaultPrevented = false;
      const evt = {
        key,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        preventDefault: () => { defaultPrevented = true; }
      };
      for (const fn of windowListeners.keydown || []) fn(evt);
      return defaultPrevented;
    }

    test("desktop without webcam shows USB QR scanner ready status", () => {
      const statusText = makeEl("qr-scanner-status").textContent;
      assert.ok(statusText.includes("wired USB QR scanner"), `Unexpected status: ${statusText}`);
    });

    // Accidental slow typing should NOT trigger preview
    const slowText = "mozon1.slowtypingtest.sig";
    for (const ch of slowText) sendKey(ch, 250);
    const slowPrevented = sendKey("Enter", 250);
    await new Promise((r) => setTimeout(r, 10));

    test("accidental slow normal keyboard input does not trigger preview", () => {
      assert.equal(slowPrevented, false);
      assert.equal(fetchCalls.filter((c) => c.url === "/api/admin/offers/qr/preview").length, 0);
    });

    // Rapid USB HID scanner burst + Enter SHOULD trigger preview with full token and expected IDs
    const validToken = "mozon1.eyJjIjo5OSwicyI6MTIzfQ.AbCdEfGhIjKlMnOpQrStUvWxYz012345";
    for (const ch of validToken) sendKey(ch, 8);
    const enterPrevented = sendKey("Enter", 8);
    await new Promise((r) => setTimeout(r, 20));

    test("USB HID scanner rapid keystrokes + Enter submits full token to preview with expectedCustomerId & expectedClaimId and populates details", () => {
      assert.equal(enterPrevented, true);
      const previews = fetchCalls.filter((c) => c.url === "/api/admin/offers/qr/preview");
      assert.equal(previews.length, 1);
      const sent = JSON.parse(previews[0].opts.body);
      assert.equal(sent.qrToken, validToken);
      assert.equal(sent.expectedCustomerId, 42);
      assert.equal(sent.expectedClaimId, 99);
      assert.equal(makeEl("qr-preview-card").hidden, false);
      assert.equal(makeEl("preview-customer-name").textContent, "Aisha");
      assert.equal(makeEl("preview-offer-title").textContent, "5% OFF");
      assert.equal(confirmCalls.length, 1, "Explicit admin confirmation must still be required");
    });

    // Duplicate scan of the same token should be ignored
    for (const ch of validToken) sendKey(ch, 8);
    sendKey("Enter", 8);
    await new Promise((r) => setTimeout(r, 10));

    test("duplicate USB scan of same token does not re-trigger preview", () => {
      const previews = fetchCalls.filter((c) => c.url === "/api/admin/offers/qr/preview");
      assert.equal(previews.length, 1);
    });
  })();

  console.log(`\n${passed} admin QR scanner UI tests passed`);
  process.exit(0);
})().catch((err) => {
  console.error("Test failure:", err);
  process.exit(1);
});
