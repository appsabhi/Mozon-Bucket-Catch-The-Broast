/**
 * Difficulty curve: unchanged below 100 points, tougher from 100 with steps at 150, 200 and 250.
 * No database or browser needed:  node tests/test_difficulty.js
 */
const assert = require("node:assert");
const { getDifficulty } = require("../game_config");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

// The curve as it was before this change (only points up to 100 matter for scores below 100)
const BEFORE = [
  { score: 0,   speed: 0.90, spawnMin: 0.80, spawnMax: 1.05, maxPieces: 3 },
  { score: 25,  speed: 0.97, spawnMin: 0.75, spawnMax: 0.98, maxPieces: 4 },
  { score: 100, speed: 1.10, spawnMin: 0.62, spawnMax: 0.85, maxPieces: 5 },
  { score: 175, speed: 1.18, spawnMin: 0.55, spawnMax: 0.75, maxPieces: 5 },
  { score: 250, speed: 1.25, spawnMin: 0.48, spawnMax: 0.66, maxPieces: 6 }
];
const MOBILE_CAP_BEFORE = 5;
const close = (a, b) => Math.abs(a - b) < 1e-9;

console.log("Difficulty curve");

test("below 100 points: tougher than original curve on desktop and mobile", () => {
  for (let s = 0; s < 100; s += 0.5) {
    for (const mobile of [false, true]) {
      const now = getDifficulty(s, mobile);
      const was = getDifficulty(s, false, BEFORE);
      assert.ok(now.speed > was.speed && now.spawnMin < was.spawnMin && now.spawnMax < was.spawnMax, `score ${s}`);
      assert.ok(now.tricky > 0, `tricky > 0 at ${s}`);
      assert.ok(now.maxPieces >= (mobile ? Math.min(was.maxPieces, MOBILE_CAP_BEFORE) : was.maxPieces), `pieces at ${s}`);
    }
  }
});

test("at exactly 100: an immediate step up (faster, quicker spawns, one more piece, trickier pieces)", () => {
  const before = getDifficulty(99.99);
  const d = getDifficulty(100);
  assert.ok(close(d.speed, 1.54) && close(d.spawnMin, 0.43) && close(d.spawnMax, 0.56));
  assert.ok(d.speed - before.speed > 0.09, "speed jumps at 100");
  assert.strictEqual(d.maxPieces, 9);
  assert.ok(close(d.tricky, 0.78) && d.tricky > before.tricky);
});

test("from 100: tougher than before at every score", () => {
  for (let s = 100; s <= 400; s++) {
    const now = getDifficulty(s);
    const was = getDifficulty(s, false, BEFORE);
    assert.ok(now.speed > was.speed, `speed at ${s}`);
    assert.ok(now.spawnMin < was.spawnMin && now.spawnMax < was.spawnMax, `spawn at ${s}`);
    assert.ok(now.maxPieces >= was.maxPieces, `pieces at ${s}`);
  }
});

test("steps at 150, 200 and 250: each tougher than the last", () => {
  const pts = [100, 150, 200, 250].map((s) => getDifficulty(s));
  for (let i = 1; i < pts.length; i++) {
    assert.ok(pts[i].speed > pts[i - 1].speed);
    assert.ok(pts[i].spawnMin < pts[i - 1].spawnMin);
    assert.ok(pts[i].maxPieces >= pts[i - 1].maxPieces);
  }
  assert.deepStrictEqual(pts.map((d) => d.maxPieces), [9, 9, 10, 10]);
});

test("never gets easier; the only sudden jump is at 100, otherwise <= 0.3% speed per point", () => {
  let prev = getDifficulty(0);
  for (let s = 1; s <= 400; s++) {
    const d = getDifficulty(s);
    assert.ok(d.speed >= prev.speed - 1e-9 && d.spawnMin <= prev.spawnMin + 1e-9 && d.maxPieces >= prev.maxPieces, `score ${s}`);
    if (s !== 100) assert.ok(d.speed - prev.speed <= 0.003 + 1e-9, `speed jump at ${s}`);
    prev = d;
  }
});

test("capped at 250: no further increase", () => {
  assert.deepStrictEqual(getDifficulty(250), getDifficulty(1000));
});

test("mobile stays fair: fewer pieces than desktop after 100, never more than 8", () => {
  assert.deepStrictEqual([100, 150, 200, 250].map((s) => getDifficulty(s, true).maxPieces), [7, 7, 8, 8]);
  for (let s = 0; s <= 400; s++) assert.ok(getDifficulty(s, true).maxPieces <= 8);
});

test("fastest spawn stays well under the server's 3.5 catches/second limit", () => {
  assert.ok(1 / getDifficulty(1000).spawnMin < 3.5 * 0.7);
});

test("tricky pieces: 45% at start, 78% at 100, rising gradually to a 95% cap", () => {
  assert.ok(close(getDifficulty(0).tricky, 0.45));
  let prev = getDifficulty(0).tricky;
  for (let s = 1; s < 100; s++) {
    const t = getDifficulty(s).tricky;
    assert.ok(t > 0 && t >= prev - 1e-9, `score ${s}`);
    prev = t;
  }
  prev = getDifficulty(100).tricky;
  assert.ok(close(prev, 0.78));
  for (let s = 101; s <= 400; s++) {
    const t = getDifficulty(s).tricky;
    assert.ok(t > 0 && t >= prev - 1e-9 && t - prev <= 0.005, `score ${s}`);
    prev = t;
  }
  assert.ok(close(getDifficulty(250).tricky, 0.95) && close(getDifficulty(1000).tricky, 0.95));
  assert.ok(close(getDifficulty(150, true).tricky, getDifficulty(150).tricky));
});

console.log(`\n${passed} difficulty tests passed`);
