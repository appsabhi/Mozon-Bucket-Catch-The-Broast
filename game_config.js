/**
 * MOZON — BUCKET CATCH THE BROAST
 * Centralized Feature Toggles & Balanced Gameplay Configuration
 *
 * Scoring Rules:
 * - Normal Food: +1 pt (Without combo) | +2 pts (With combo x2)
 * - Golden Broast: +3 pts (Without combo) | +6 pts (With combo x2)
 * - Bomb: -10 pts (Never multiplied, score floor at 0)
 *
 * Combo Rules:
 * - Consecutive successful catches 1–4: x1
 * - 5 or more consecutive successful catches: x2 (Max x2, no x3 or x4)
 * - Reset on missed food (normal or Golden Broast) or caught bomb
 * - Missing bomb does NOT reset combo
 *
 * Spawning Rules:
 * - Golden Broast: exactly 1.5% probability (max 1 active)
 *   (internal keys stay goldenMandi / "golden-mandi" — shared with server score verification)
 * - Bomb Hazard: exactly 2.5% probability (max 1 active)
 *
 * Safe Rollback: Setting all GAME_FEATURES to false fully restores original game behavior.
 */

// Centralized Feature Toggles (Independently controllable)
const GAME_FEATURES = {
  goldenMandi: true,
  comboCatch: true,
  floatingScores: true,
  bomb: true
};

// Balanced Gameplay Constants & Tuning Parameters
const GAME_CONFIG = {
  // Base catch points
  normalFoodPoints: 1,
  goldenMandiPoints: 3,
  bombPoints: -10,

  // Feature 1: Golden Broast
  goldenMandiSpawnChance: 0.015, // Exactly 1.5% probability

  // Feature 2: Combo Catch (x2 Only)
  comboActivationCount: 5,      // 5th consecutive catch activates x2
  comboMultiplier: 2,           // x2 multiplier only (x3 and x4 removed)

  // Feature 3: Bomb Hazard
  bombSpawnChance: 0.025,       // Exactly 2.5% probability

  // Core Game Rules (strictly preserved)
  missLimit: 5,                 // Exactly 5 misses ends game
  offerEligibilityScore: 100,   // Verified score needed to unlock offer

  // Broast catch rule: share of the piece's area that must overlap the bucket's catching area.
  // 0 = touch: any part of the piece touching the bucket (rim to base, full bucket width) catches it.
  // (0.5 would be the stricter "at least 50% of the piece over the opening" rule.)
  catchOverlapThreshold: 0
};

/**
 * Difficulty curve (client gameplay pacing only; scoring and server verification do not use it).
 * Progression follows the live score. Between two points, fall speed and spawn interval are
 * interpolated linearly, so every point scored changes them only a little (no sudden spikes).
 * The number of pieces allowed at once steps up by one at each point's score.
 *   speed     multiplier on the base fall speed range (desktop 125-165 px/s, mobile 108-142 px/s,
 *             scaled to the arena height, so a piece always takes ~560/speed seconds to fall)
 *   spawnMin/spawnMax  seconds between new pieces (random within the range)
 *   maxPieces pieces falling at once on desktop
 *   mobilePieces pieces falling at once on mobile (smaller screen, so it rises more slowly)
 *   tricky    share (0..1) of new broast pieces that move in a tricky way: a wide fast "zigzag"
 *             or a "surge" that suddenly speeds up part-way down. 0 below 100 points, 18% the
 *             moment 100 is reached, then 24% at 150, 30% at 200, 35% from 250. Bombs are never tricky.
 * Below 100 points the curve is the standard one. Two points share score 100: the curve climbs to
 * the first (standard) one, and at 100 it switches straight to the second, so the game gets
 * noticeably harder and trickier the moment 100 is reached, then keeps rising to 250.
 */
const DIFFICULTY_CURVE = [
  { score: 0,   speed: 0.90, spawnMin: 0.80, spawnMax: 1.05, maxPieces: 3, mobilePieces: 3, tricky: 0 },    // easy start
  { score: 25,  speed: 0.97, spawnMin: 0.75, spawnMax: 0.98, maxPieces: 4, mobilePieces: 4, tricky: 0 },
  { score: 100, speed: 1.10, spawnMin: 0.62, spawnMax: 0.85, maxPieces: 5, mobilePieces: 5, tricky: 0 },    // reached just before 100
  { score: 100, speed: 1.20, spawnMin: 0.56, spawnMax: 0.77, maxPieces: 6, mobilePieces: 5, tricky: 0.18 }, // at 100: instant step up
  { score: 150, speed: 1.28, spawnMin: 0.52, spawnMax: 0.71, maxPieces: 6, mobilePieces: 5, tricky: 0.24 },
  { score: 200, speed: 1.36, spawnMin: 0.48, spawnMax: 0.66, maxPieces: 6, mobilePieces: 6, tricky: 0.30 },
  { score: 250, speed: 1.45, spawnMin: 0.44, spawnMax: 0.60, maxPieces: 7, mobilePieces: 6, tricky: 0.35 }  // cap: no further increase
];
const DIFFICULTY_MOBILE_MAX_PIECES = 6; // hard cap on mobile, whatever the curve says

/**
 * Difficulty settings for a score: { speed, spawnMin, spawnMax, maxPieces, tricky }.
 * Pure function: same score in, same settings out.
 */
function getDifficulty(score, isMobile = false, curve = DIFFICULTY_CURVE) {
  const s = Math.max(0, Number(score) || 0);
  let lo = curve[0];
  let hi = curve[curve.length - 1];
  for (let i = 0; i < curve.length - 1; i++) {
    if (s < curve[i + 1].score) { lo = curve[i]; hi = curve[i + 1]; break; }
    lo = curve[i + 1]; hi = curve[i + 1];
  }
  const span = hi.score - lo.score;
  const f = span > 0 ? Math.min(1, (s - lo.score) / span) : 0;
  const mix = (key) => lo[key] + (hi[key] - lo[key]) * f;
  const maxPieces = isMobile
    ? Math.min(lo.mobilePieces || lo.maxPieces, DIFFICULTY_MOBILE_MAX_PIECES)
    : lo.maxPieces;
  const tricky = Math.max(0, Math.min(1, (lo.tricky || 0) + ((hi.tricky || 0) - (lo.tricky || 0)) * f));
  return { speed: mix("speed"), spawnMin: mix("spawnMin"), spawnMax: mix("spawnMax"), maxPieces, tricky };
}

/**
 * Share (0..1) of a broast piece's area that overlaps the bucket's catching area.
 * Both are axis-aligned rectangles in play-area pixels:
 *   piece: { x, y, w, h }  centre x/y with the piece's width and height
 *   zone:  { left, right, top, bottom }  the bucket opening, from the rim line down to the bucket base
 */
function getCatchOverlapRatio(piece, zone) {
  const area = piece.w * piece.h;
  if (!(area > 0)) return 0;
  const overlapW = Math.max(0, Math.min(piece.x + piece.w / 2, zone.right) - Math.max(piece.x - piece.w / 2, zone.left));
  const overlapH = Math.max(0, Math.min(piece.y + piece.h / 2, zone.bottom) - Math.max(piece.y - piece.h / 2, zone.top));
  return (overlapW * overlapH) / area;
}

/**
 * Per-frame catch decision for a falling broast piece that has not been decided yet:
 *   "catch"   - at least `threshold` of its area overlaps the catching area (award points once);
 *               a threshold of 0 means any overlap at all (the piece touches the bucket)
 *   "miss"    - the whole piece is below the rim line without ever reaching the threshold, so it can
 *               no longer drop into the bucket (it then falls on to the normal miss handling)
 *   "pending" - not decided yet; check again next frame
 */
function evaluateBroastCatch(piece, zone, threshold = GAME_CONFIG.catchOverlapThreshold) {
  const ratio = getCatchOverlapRatio(piece, zone);
  if (threshold > 0 ? ratio >= threshold - 1e-9 : ratio > 0) return { result: "catch", ratio }; // tolerance so exactly 50% counts
  if (piece.y - piece.h / 2 >= zone.top) return { result: "miss", ratio };
  return { result: "pending", ratio };
}

/**
 * Universal Scoring Calculation Formula:
 * - Normal food: +1 (without combo) | +2 (with combo x2)
 * - Golden Broast: +3 (without combo) | +6 (with combo x2)
 * - Bomb: -10 (deduction is never multiplied, score floor at 0)
 *
 * @param {string} itemType - 'normal' | 'golden-mandi' | 'bomb'
 * @param {number} consecutiveCatches - Current consecutive catch count
 * @param {object} features - Feature toggles
 * @param {object} config - Game config values
 * @returns {object} - { awardedPoints, basePoints, comboMultiplier, isBomb }
 */
function calculateCatchPoints(itemType, consecutiveCatches = 0, features = GAME_FEATURES, config = GAME_CONFIG) {
  // If all 4 features are disabled, use original fallback (1 point per food catch)
  const allDisabled = !features.goldenMandi && !features.comboCatch && !features.floatingScores && !features.bomb;
  if (allDisabled) {
    if (itemType === "bomb") {
      return { awardedPoints: 0, basePoints: 0, comboMultiplier: 1, isBomb: true };
    }
    return {
      awardedPoints: 1,
      basePoints: 1,
      comboMultiplier: 1,
      isBomb: false
    };
  }

  // 1. Bomb Hazard Catch: -10 points (never multiplied by combo!)
  if (itemType === "bomb") {
    const penalty = features.bomb ? (config.bombPoints || -10) : 0;
    return {
      awardedPoints: penalty,
      basePoints: penalty,
      comboMultiplier: 1,
      isBomb: true
    };
  }

  // 2. Active Combo Multiplier: x2 after 5 consecutive successful food catches
  let comboMultiplier = 1;
  if (features.comboCatch && consecutiveCatches >= (config.comboActivationCount || 5)) {
    comboMultiplier = config.comboMultiplier || 2;
  }

  // 3. Golden Broast Catch: +3 base (+6 with combo x2)
  if (itemType === "golden-mandi") {
    const base = features.goldenMandi ? (config.goldenMandiPoints || 3) : (config.normalFoodPoints || 1);
    const awarded = base * comboMultiplier;
    return {
      awardedPoints: awarded,
      basePoints: base,
      comboMultiplier,
      isBomb: false
    };
  }

  // 4. Normal Food Catch: +1 base (+2 with combo x2)
  const base = config.normalFoodPoints || 1;
  const awarded = base * comboMultiplier;
  return {
    awardedPoints: awarded,
    basePoints: base,
    comboMultiplier,
    isBomb: false
  };
}

// Browser environment
if (typeof window !== "undefined") {
  window.GAME_FEATURES = GAME_FEATURES;
  window.GAME_CONFIG = GAME_CONFIG;
  window.calculateCatchPoints = calculateCatchPoints;
  window.getCatchOverlapRatio = getCatchOverlapRatio;
  window.evaluateBroastCatch = evaluateBroastCatch;
  window.getDifficulty = getDifficulty;
}

// Node.js CommonJS environment
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    GAME_FEATURES,
    GAME_CONFIG,
    calculateCatchPoints,
    getCatchOverlapRatio,
    evaluateBroastCatch,
    DIFFICULTY_CURVE,
    getDifficulty
  };
}
