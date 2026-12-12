/**
 * Broast catch rule (game uses touch = threshold 0; the 50% tests pass 0.5 explicitly): a piece scores once, as soon as at least 50% of its area overlaps the bucket's
 * catching area (opening width, rim line down to the base). No database or browser needed:
 *   node tests/test_catch_overlap.js
 */
const assert = require("node:assert");
const { GAME_CONFIG, getCatchOverlapRatio, evaluateBroastCatch, calculateCatchPoints, GAME_FEATURES } = require("../game_config");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

// Catching area: 90 px wide opening (like a 156 px desktop bucket), 100 px deep below the rim at y=500
const zone = { left: 100, right: 190, top: 500, bottom: 600 };
const W = 40;
const H = 40;
// Piece horizontally positioned so that `frac` of its width is inside the opening (entering from the left)
const xFor = (frac) => zone.left - W / 2 + frac * W;
// Piece fully below the rim line (vertically 100% inside the catching area)
const yInside = zone.top + H / 2 + 10;

console.log("Catch overlap rule");

test("game rule requires 35% overlap inside bucket opening", () => {
  assert.strictEqual(GAME_CONFIG.catchOverlapThreshold, 0.35);
});

test("opening rule: outer-edge graze does not catch, entering the opening catches", () => {
  assert.notStrictEqual(evaluateBroastCatch({ x: xFor(0.02), y: yInside, w: W, h: H }, zone).result, "catch"); // 2% edge graze
  assert.notStrictEqual(evaluateBroastCatch({ x: xFor(0.20), y: yInside, w: W, h: H }, zone).result, "catch"); // 20% edge touch
  assert.strictEqual(evaluateBroastCatch({ x: xFor(0.35), y: yInside, w: W, h: H }, zone).result, "catch"); // 35% entering opening
  assert.strictEqual(evaluateBroastCatch({ x: 145, y: yInside, w: W, h: H }, zone).result, "catch"); // centered inside opening
  assert.strictEqual(evaluateBroastCatch({ x: zone.left - W / 2 - 1, y: yInside, w: W, h: H }, zone).result, "miss"); // 1px clear of the side
  assert.strictEqual(evaluateBroastCatch({ x: zone.left - W / 2, y: zone.top - 100, w: W, h: H }, zone).result, "pending");
});

test("overlap ratio is the overlapping share of the piece's area", () => {
  assert.strictEqual(getCatchOverlapRatio({ x: 145, y: yInside, w: W, h: H }, zone), 1);
  assert.strictEqual(getCatchOverlapRatio({ x: xFor(0.25), y: yInside, w: W, h: H }, zone), 0.25);
  assert.strictEqual(getCatchOverlapRatio({ x: 145, y: zone.top, w: W, h: H }, zone), 0.5); // half below the rim
  assert.strictEqual(getCatchOverlapRatio({ x: 400, y: yInside, w: W, h: H }, zone), 0);
  assert.strictEqual(getCatchOverlapRatio({ x: 145, y: 100, w: W, h: H }, zone), 0);
});

test("below 50% (40%): not caught", () => {
  const r = evaluateBroastCatch({ x: xFor(0.4), y: yInside, w: W, h: H }, zone, 0.5);
  assert.ok(Math.abs(r.ratio - 0.4) < 1e-9);
  assert.notStrictEqual(r.result, "catch");
});

test("just below 50% (49.9%): not caught", () => {
  assert.notStrictEqual(evaluateBroastCatch({ x: xFor(0.499), y: yInside, w: W, h: H }, zone, 0.5).result, "catch");
});

test("exactly 50%: caught", () => {
  assert.strictEqual(evaluateBroastCatch({ x: xFor(0.5), y: yInside, w: W, h: H }, zone, 0.5).result, "catch");
  // 50% made of 80% width x 62.5% height (piece still crossing the rim)
  const y = zone.top - H / 2 + 0.625 * H;
  const r = evaluateBroastCatch({ x: xFor(0.8), y, w: W, h: H }, zone, 0.5);
  assert.strictEqual(r.ratio, 0.5);
  assert.strictEqual(r.result, "catch");
});

test("exactly 50% with non-round sizes (floating point): caught", () => {
  for (const w of [41.3, 57.77, 83.1, 109.9]) {
    const piece = { x: zone.left - w / 2 + 0.5 * w, y: zone.top + 0.37 * w + 1, w, h: 0.74 * w };
    assert.strictEqual(evaluateBroastCatch(piece, zone, 0.5).result, "catch", `w=${w}`);
  }
});

test("above 50% (60%): caught", () => {
  assert.strictEqual(evaluateBroastCatch({ x: xFor(0.6), y: yInside, w: W, h: H }, zone, 0.5).result, "catch");
});

test("wider-than-opening piece: only the part over the opening counts", () => {
  const wide = { x: 145, y: yInside, w: 110, h: 45 }; // opening 90 of 110 = 81.8%
  assert.ok(Math.abs(getCatchOverlapRatio(wide, zone) - 90 / 110) < 1e-9);
  assert.strictEqual(evaluateBroastCatch(wide, zone, 0.5).result, "catch");
});

test("a piece still above the rim is pending, not missed", () => {
  assert.strictEqual(evaluateBroastCatch({ x: 145, y: 300, w: W, h: H }, zone, 0.5).result, "pending");
  assert.strictEqual(evaluateBroastCatch({ x: xFor(0.3), y: zone.top, w: W, h: H }, zone, 0.5).result, "pending");
});

test("fully below the rim without reaching 50%: missed", () => {
  assert.strictEqual(evaluateBroastCatch({ x: xFor(0.3), y: zone.top + H / 2, w: W, h: H }, zone, 0.5).result, "miss");
  assert.strictEqual(evaluateBroastCatch({ x: 400, y: yInside, w: W, h: H }, zone, 0.5).result, "miss");
});

/**
 * Frame-by-frame fall through the rim, mirroring the game loop: decide only while undecided,
 * a catch removes the piece from play, a miss hands it to the normal miss handling.
 */
function simulateFall(frac, fps, vy = 150) {
  const piece = { x: xFor(frac), y: zone.top - 200, w: W, h: H };
  const dt = 1 / fps;
  let catches = 0;
  let decided = null;
  let caughtRatio = null;
  for (let frame = 0; frame < fps * 5 && piece.y - piece.h / 2 < 900; frame++) {
    piece.y += vy * dt;
    if (decided || piece.y + piece.h / 2 <= zone.top) continue;
    const r = evaluateBroastCatch(piece, zone, 0.5);
    if (r.result === "catch") { catches++; decided = "catch"; caughtRatio = r.ratio; }
    else if (r.result === "miss") decided = "miss";
  }
  return { catches, decided, caughtRatio };
}

for (const fps of [30, 60]) {
  test(`falling piece at ${fps} FPS: 40% never scores and is missed`, () => {
    const r = simulateFall(0.4, fps);
    assert.strictEqual(r.catches, 0);
    assert.strictEqual(r.decided, "miss");
  });
  test(`falling piece at ${fps} FPS: exactly 50% scores once`, () => {
    const r = simulateFall(0.5, fps);
    assert.strictEqual(r.catches, 1);
    assert.ok(r.caughtRatio >= 0.5 - 1e-9);
  });
  test(`falling piece at ${fps} FPS: 60% and 100% score once, as soon as 50% is reached`, () => {
    for (const frac of [0.6, 1]) {
      const r = simulateFall(frac, fps);
      assert.strictEqual(r.catches, 1);
      assert.ok(r.caughtRatio >= 0.5 && r.caughtRatio < 0.5 + (150 / fps) / H + 1e-9, `caught at ratio ${r.caughtRatio}`);
    }
  });
}

test("score values per catch are unchanged", () => {
  assert.strictEqual(calculateCatchPoints("normal", 0, GAME_FEATURES, GAME_CONFIG).awardedPoints, 1);
  assert.strictEqual(calculateCatchPoints("normal", 5, GAME_FEATURES, GAME_CONFIG).awardedPoints, 2);
  assert.strictEqual(calculateCatchPoints("golden-mandi", 0, GAME_FEATURES, GAME_CONFIG).awardedPoints, 3);
  assert.strictEqual(calculateCatchPoints("golden-mandi", 5, GAME_FEATURES, GAME_CONFIG).awardedPoints, 6);
});

console.log(`\n${passed} catch-overlap tests passed`);
