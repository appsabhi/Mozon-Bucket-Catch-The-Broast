/**
 * HMAC-SHA256 QR redemption token generation and verification.
 * Tokens identify (claimId, gameSessionId) without containing any customer PII.
 */
const crypto = require("node:crypto");

const TOKEN_PREFIX = "mozon1";
const MIN_SECRET_LENGTH = 16;
let devEphemeralSecret = null;

function getQrSigningSecret({ isProduction = false } = {}) {
  const envSecret = process.env.QR_SIGNING_SECRET ? String(process.env.QR_SIGNING_SECRET).trim() : "";
  if (envSecret.length >= MIN_SECRET_LENGTH) {
    return envSecret;
  }
  if (isProduction) {
    return null;
  }
  if (!devEphemeralSecret) {
    devEphemeralSecret = crypto.randomBytes(32).toString("hex");
  }
  return devEphemeralSecret;
}

function createQrRedemptionToken(claimId, gameSessionId, secret) {
  if (!secret || typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) {
    throw new Error("QR_SIGNING_SECRET is missing or too short.");
  }
  if (typeof claimId !== "string" || !claimId || claimId.length > 64) {
    throw new Error("Invalid claimId for QR token.");
  }
  if (typeof gameSessionId !== "string" || !gameSessionId || gameSessionId.length > 64) {
    throw new Error("Invalid gameSessionId for QR token.");
  }
  const payloadB64 = Buffer.from(
    JSON.stringify({ v: 1, cid: claimId, gsid: gameSessionId }),
    "utf8"
  ).toString("base64url");
  const sigB64 = crypto
    .createHmac("sha256", secret)
    .update(payloadB64)
    .digest("base64url");
  return `${TOKEN_PREFIX}.${payloadB64}.${sigB64}`;
}

function verifyQrRedemptionToken(token, secret) {
  if (!secret || typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) {
    return { valid: false, reason: "missing_secret" };
  }
  if (typeof token !== "string" || !token || token.length > 512) {
    return { valid: false, reason: "invalid_format" };
  }
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || !parts[1] || !parts[2]) {
    return { valid: false, reason: "invalid_format" };
  }

  const [, payloadB64, sigB64] = parts;
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(payloadB64)
    .digest();
  let actualSig;
  try {
    actualSig = Buffer.from(sigB64, "base64url");
  } catch (_) {
    return { valid: false, reason: "invalid_signature" };
  }
  if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(expectedSig, actualSig)) {
    return { valid: false, reason: "invalid_signature" };
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch (_) {
    return { valid: false, reason: "invalid_payload" };
  }

  if (
    !payload ||
    typeof payload !== "object" ||
    payload.v !== 1 ||
    typeof payload.cid !== "string" ||
    !payload.cid ||
    payload.cid.length > 64 ||
    typeof payload.gsid !== "string" ||
    !payload.gsid ||
    payload.gsid.length > 64
  ) {
    return { valid: false, reason: "invalid_payload" };
  }

  return {
    valid: true,
    claimId: payload.cid,
    gameSessionId: payload.gsid
  };
}

module.exports = {
  TOKEN_PREFIX,
  MIN_SECRET_LENGTH,
  getQrSigningSecret,
  createQrRedemptionToken,
  verifyQrRedemptionToken
};
