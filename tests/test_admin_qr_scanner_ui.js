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

// Stub db.js with minimal no-op mock so server.js loads without touching production DB
const dbPath = require.resolve("../db");
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    init: async () => {},
    query: async () => [],
    queryOne: async () => null,
    transaction: async (cb) => cb({ query: async () => [], queryOne: async () => null }),
    isNeon: () => true,
    getActiveEngine: () => "mock-postgresql"
  }
};

const server = require("../server");

function fetchAdminHtml() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => server.handleRequest(req, res));
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      http.get(`http://127.0.0.1:${port}/admin/game-analytics`, (res) => {
        let html = "";
        res.on("data", (c) => { html += c; });
        res.on("end", () => {
          srv.close();
          resolve({ status: res.statusCode, html });
        });
      }).on("error", (err) => { srv.close(); reject(err); });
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
  const { status, html } = await fetchAdminHtml();
  assert.equal(status, 200);

  console.log("Admin Dashboard QR Scanner UI");

  test("common SCAN CUSTOMER QR button is removed and per-row SCAN QR button is rendered", () => {
    assert.ok(!html.includes('id="open-qr-scanner-btn"'));
    assert.ok(!html.includes("SCAN CUSTOMER QR"));
    assert.ok(!html.includes("data-claim-customer"));
    assert.ok(html.includes('class="claim-btn qr-row-scan-btn"'));
    assert.ok(html.includes('data-scan-customer='));
    assert.ok(html.includes("SCAN QR"));
    assert.ok(html.includes('id="qr-scanner-modal"'));
    assert.ok(html.includes('id="qr-video"'));
    assert.ok(html.includes('id="close-qr-scanner-btn"'));
    assert.ok(!html.includes('id="qr-manual-form"'));
    assert.ok(!html.includes('id="qr-manual-input"'));
    assert.ok(!html.includes('id="qr-preview-card"'));
  });

  test("embedded admin dashboard <script> has valid JavaScript syntax", () => {
    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
    const inlineScript = scripts.map((m) => m[1]).find((s) => s.includes("openQrScannerForCustomer"));
    assert.ok(inlineScript, "Expected inline admin dashboard script");
    // Throws SyntaxError if any template literal escaping or JS syntax is broken
    new Function(inlineScript);
  });

  test("scanner stops camera tracks on close, detection, visibilitychange, and pagehide", () => {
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
    assert.ok(html.includes("showQrAlreadyRedeemedPopup(data.claim)"));
    assert.ok(html.includes("loadCustomerOffers();"));
    assert.ok(html.includes("loadOverview();"));
  });

  test("scanner distinguishes insecure HTTP, unsupported browser, permission denied, missing camera, and init failure with USB scanner guidance", () => {
    assert.ok(html.includes("window.isSecureContext === false"));
    assert.ok(html.includes("Camera scanning requires a secure HTTPS connection. Open this dashboard using its HTTPS address, or use a wired USB QR scanner."));
    assert.ok(html.includes("Ready for wired USB QR scanner."));
    assert.ok(html.includes("NotFoundError"));
    assert.ok(html.includes("SecurityError"));
    assert.ok(html.includes("handleUsbScannerKeydown"));
  });

  await (async () => {
    const vm = require("node:vm");
    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
    const inlineScript = scripts.map((m) => m[1]).find((s) => s.includes("openQrScannerForCustomer"));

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
      document: {
        activeElement: { tagName: "BODY" },
        hidden: false,
        getElementById: (id) => makeEl(id),
        addEventListener: () => {},
        querySelector: () => null,
        querySelectorAll: () => []
      },
      navigator: {}, // Simulates desktop browser without webcam / mediaDevices
      window: {
        isSecureContext: true,
        location: { origin: "http://127.0.0.1:3000", href: "http://127.0.0.1:3000/admin/game-analytics" },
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
    // Allow initial loadDashboardData() promises to settle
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

    // Open modal for customer 42 (no webcam on desktop)
    sandbox.openQrScannerForCustomer(42);
    await new Promise((r) => setTimeout(r, 10));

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

    test("USB HID scanner rapid keystrokes + Enter submits full token to preview with expectedCustomerId & expectedClaimId", () => {
      assert.equal(enterPrevented, true);
      const previews = fetchCalls.filter((c) => c.url === "/api/admin/offers/qr/preview");
      assert.equal(previews.length, 1);
      const sent = JSON.parse(previews[0].opts.body);
      assert.equal(sent.qrToken, validToken);
      assert.equal(sent.expectedCustomerId, 42);
      assert.equal(sent.expectedClaimId, 99);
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
