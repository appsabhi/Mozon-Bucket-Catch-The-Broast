/**
 * Unit tests for HMAC-SHA256 QR redemption token generation and verification.
 * No database or browser needed:  node tests/test_qr_token.js
 */
const assert = require("node:assert/strict");
const {
  TOKEN_PREFIX,
  getQrSigningSecret,
  createQrRedemptionToken,
  verifyQrRedemptionToken
} = require("../qr_token");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

const TEST_SECRET = "test-qr-signing-secret-with-32-bytes-min";

console.log("QR redemption token generation & verification");

test("generates URL-safe token containing only claimId and gameSessionId (no PII)", () => {
  const token = createQrRedemptionToken("claim_abc123", "sess_xyz789", TEST_SECRET);
  assert.ok(token.startsWith(`${TOKEN_PREFIX}.`));
  const parts = token.split(".");
  assert.equal(parts.length, 3);
  const decoded = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  assert.deepEqual(decoded, { v: 1, cid: "claim_abc123", gsid: "sess_xyz789" });
});

test("validates authentic token and extracts exact claimId and gameSessionId", () => {
  const token = createQrRedemptionToken("claim_abc123", "sess_xyz789", TEST_SECRET);
  const res = verifyQrRedemptionToken(token, TEST_SECRET);
  assert.equal(res.valid, true);
  assert.equal(res.claimId, "claim_abc123");
  assert.equal(res.gameSessionId, "sess_xyz789");
});

test("rejects tampered payload, tampered signature, wrong secret, and malformed tokens", () => {
  const token = createQrRedemptionToken("claim_abc123", "sess_xyz789", TEST_SECRET);
  const [prefix, payloadB64, sigB64] = token.split(".");

  // Tampered payload
  const forgedPayload = Buffer.from(
    JSON.stringify({ v: 1, cid: "claim_other", gsid: "sess_xyz789" }),
    "utf8"
  ).toString("base64url");
  assert.equal(verifyQrRedemptionToken(`${prefix}.${forgedPayload}.${sigB64}`, TEST_SECRET).valid, false);

  // Tampered signature
  const badSig = sigB64.slice(0, -2) + (sigB64.endsWith("AA") ? "BB" : "AA");
  assert.equal(verifyQrRedemptionToken(`${prefix}.${payloadB64}.${badSig}`, TEST_SECRET).valid, false);

  // Wrong secret
  assert.equal(verifyQrRedemptionToken(token, "completely-different-secret-value").valid, false);

  // Malformed tokens
  assert.equal(verifyQrRedemptionToken("", TEST_SECRET).valid, false);
  assert.equal(verifyQrRedemptionToken("wrongprefix.abc.def", TEST_SECRET).valid, false);
  assert.equal(verifyQrRedemptionToken(`${prefix}.${payloadB64}`, TEST_SECRET).valid, false);
  assert.equal(verifyQrRedemptionToken(null, TEST_SECRET).valid, false);
});

test("same claim always produces the exact same token", () => {
  const t1 = createQrRedemptionToken("claim_same", "sess_same", TEST_SECRET);
  const t2 = createQrRedemptionToken("claim_same", "sess_same", TEST_SECRET);
  assert.equal(t1, t2);
});

test("different claims produce different tokens", () => {
  const t1 = createQrRedemptionToken("claim_1", "sess_1", TEST_SECRET);
  const t2 = createQrRedemptionToken("claim_2", "sess_1", TEST_SECRET);
  const t3 = createQrRedemptionToken("claim_1", "sess_2", TEST_SECRET);
  assert.notEqual(t1, t2);
  assert.notEqual(t1, t3);
  assert.notEqual(t2, t3);
});

test("production secret lookup fails safely when QR_SIGNING_SECRET is missing or too short (never uses ADMIN_PASSWORD)", () => {
  const prevQr = process.env.QR_SIGNING_SECRET;
  const prevAdmin = process.env.ADMIN_PASSWORD;
  try {
    process.env.ADMIN_PASSWORD = "some_admin_password_over_16_chars";
    delete process.env.QR_SIGNING_SECRET;
    assert.equal(getQrSigningSecret({ isProduction: true }), null);

    process.env.QR_SIGNING_SECRET = "too-short";
    assert.equal(getQrSigningSecret({ isProduction: true }), null);

    process.env.QR_SIGNING_SECRET = TEST_SECRET;
    assert.equal(getQrSigningSecret({ isProduction: true }), TEST_SECRET);
  } finally {
    if (prevQr === undefined) delete process.env.QR_SIGNING_SECRET;
    else process.env.QR_SIGNING_SECRET = prevQr;
    if (prevAdmin === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevAdmin;
  }
});

console.log(`\n${passed} QR token tests passed`);
