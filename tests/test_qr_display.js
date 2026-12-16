/**
 * Unit tests for Step 3: Customer QR Code Display (qr_code.js, index.html, app.js).
 * No database or browser needed:  node tests/test_qr_display.js
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { encodeQrMatrix, renderQrSvg } = require("../qr_code");
const { createQrRedemptionToken } = require("../qr_token");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

const rootDir = path.join(__dirname, "..");
const indexHtml = fs.readFileSync(path.join(rootDir, "index.html"), "utf8");
const appJs = fs.readFileSync(path.join(rootDir, "app.js"), "utf8");
const serverJs = fs.readFileSync(path.join(rootDir, "server.js"), "utf8");

console.log("Customer QR code display");

test("encodes a real signed mozon1 token into a valid QR matrix with finder patterns", () => {
  const token = createQrRedemptionToken(
    "claim_12345678-1234-4123-8123-1234567890ab",
    "sess_12345678-1234-4123-8123-1234567890ab",
    "test-qr-signing-secret-with-32-bytes"
  );
  const matrix = encodeQrMatrix(token);
  const n = matrix.length;
  assert.ok(n >= 21 && (n - 17) % 4 === 0, `Invalid QR matrix size ${n}`);
  // Top-left 7x7 finder pattern outer border
  for (let i = 0; i < 7; i++) {
    assert.equal(matrix[0][i], 1);
    assert.equal(matrix[6][i], 1);
    assert.equal(matrix[i][0], 1);
    assert.equal(matrix[i][6], 1);
  }
  // Dark module at (n - 8, 8)
  assert.equal(matrix[n - 8][8], 1);
});

test("renders crisp high-contrast SVG without exposing raw token text", () => {
  const token = createQrRedemptionToken("claim_abc", "sess_xyz", "test-qr-signing-secret-with-32-bytes");
  const svg1 = renderQrSvg(token);
  const svg2 = renderQrSvg(token);
  assert.equal(svg1, svg2, "Same token must produce identical QR SVG");
  assert.ok(svg1.startsWith("<svg "));
  assert.ok(svg1.includes('fill="#FFFFFF"'));
  assert.ok(svg1.includes('fill="#000000"'));
  assert.ok(!svg1.includes(token), "SVG must not contain raw token as visible/attribute text");

  const otherToken = createQrRedemptionToken("claim_def", "sess_xyz", "test-qr-signing-secret-with-32-bytes");
  assert.notEqual(svg1, renderQrSvg(otherToken));
});

test("index.html includes qr_code.js and hidden QR section with required copy", () => {
  const qrScriptPos = indexHtml.indexOf('<script src="qr_code.js"></script>');
  const appScriptPos = indexHtml.indexOf('<script src="app.js"></script>');
  assert.ok(qrScriptPos !== -1 && appScriptPos !== -1 && qrScriptPos < appScriptPos);
  assert.ok(indexHtml.includes('id="offer-qr-section" hidden'));
  assert.ok(indexHtml.includes('id="offer-qr-frame"'));
  assert.ok(indexHtml.includes('id="offer-qr-unavailable" hidden'));
  assert.ok(indexHtml.includes("YOUR REDEMPTION QR CODE"));
  assert.ok(indexHtml.includes("Show this QR code to our staff to redeem your offer."));
});

test("app.js renders QR only for confirmed claims, prevents duplicates, handles missing token, and syncs on refresh", () => {
  assert.ok(appJs.includes("renderClaimQrCode(claim);"));
  assert.ok(appJs.includes('claim.claimId !== "assigned" && claim.claimId !== "pending"'));
  assert.ok(appJs.includes("lastRenderedQrToken !== token || !qrFrame.firstElementChild"));
  assert.ok(appJs.includes("qrUnavailable.hidden = false;"));
  assert.ok(appJs.includes("syncClaimFromServer(savedClaim.gameSessionId);"));
  assert.ok(appJs.includes("/api/offers/claim?gameSessionId="));
});

test("regression: server.js allowlists /qr_code.js in PUBLIC_STATIC_FILES so browser loads MozonQrCode", () => {
  assert.ok(serverJs.includes('"/qr_code.js"'), "/qr_code.js must be in PUBLIC_STATIC_FILES");
});

test("regression: longest real UUID-based signed token encodes and renders cleanly", () => {
  const longestClaimId = "claim_ffffffff-ffff-4fff-bfff-ffffffffffff";
  const longestSessionId = "sess_ffffffff-ffff-4fff-bfff-ffffffffffff";
  const token = createQrRedemptionToken(longestClaimId, longestSessionId, "test-qr-signing-secret-with-32-bytes");
  assert.ok(token.length >= 190);
  const svg = renderQrSvg(token);
  assert.ok(svg.startsWith("<svg ") && svg.endsWith("</svg>"));
});

test("customer claimed confirmation markup and polling lifecycle are present", () => {
  assert.ok(indexHtml.includes('id="offer-redeemed-success"'));
  assert.ok(indexHtml.includes("SUCCESSFULLY SCANNED!"));
  assert.ok(indexHtml.includes("You have successfully claimed your offer."));
  assert.ok(indexHtml.includes("OFFER CLAIMED"));
  assert.ok(indexHtml.includes('id="offer-redeem-section"'));
  assert.ok(appJs.includes('claim.claimStatus === "claimed"'));
  assert.ok(appJs.includes("startClaimStatusPolling(claim);"));
  assert.ok(appJs.includes("stopClaimStatusPolling();"));
  assert.ok(appJs.includes("CLAIM_POLL_INTERVAL_MS = 3500"));
});

console.log(`\n${passed} QR display tests passed`);
