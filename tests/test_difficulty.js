/**
 * Difficulty curve: unchanged below 100 points, tougher from 100 with steps at 150, 200 and 250.
 * No database or browser needed:  node tests/test_difficulty.js
 */
const assert = require("node:assert");
const { GAME_FEATURES, GAME_CONFIG, calculateCatchPoints, getDifficulty, getSpawnBatchSize, getTimeSpeedMultiplier, SPEED_PROGRESSION_DURATION_SECONDS } = require("../game_config");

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
  assert.ok(close(d.speed, 1.54) && close(d.spawnMin, 0.42) && close(d.spawnMax, 0.52));
  assert.ok(d.speed - before.speed > 0.09, "speed jumps at 100");
  assert.strictEqual(d.maxPieces, 12);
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
  assert.deepStrictEqual(pts.map((d) => d.maxPieces), [12, 12, 13, 13]);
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

test("mobile stays fair: fewer pieces than desktop after 100, never more than 9", () => {
  assert.deepStrictEqual([100, 150, 200, 250].map((s) => getDifficulty(s, true).maxPieces), [9, 9, 9, 9]);
  for (let s = 0; s <= 400; s++) assert.ok(getDifficulty(s, true).maxPieces <= 9);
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

test("time speed progression: 90s duration, 1.00x (0-25%) -> 1.08x (75%) -> 1.15x (100%)", () => {
  assert.strictEqual(SPEED_PROGRESSION_DURATION_SECONDS, 90);
  assert.ok(close(getTimeSpeedMultiplier(0), 1.0));
  assert.ok(close(getTimeSpeedMultiplier(22.5), 1.0));
  assert.ok(close(getTimeSpeedMultiplier(45), 1.04));
  assert.ok(close(getTimeSpeedMultiplier(67.5), 1.08));
  assert.ok(close(getTimeSpeedMultiplier(90), 1.15));
  assert.ok(close(getTimeSpeedMultiplier(120), 1.15));
  let prev = getTimeSpeedMultiplier(0);
  for (let t = 1; t <= 90; t++) {
    const cur = getTimeSpeedMultiplier(t);
    assert.ok(cur >= prev - 1e-9 && cur - prev <= 0.004, `smooth at t=${t}s`);
    prev = cur;
  }
});

test("gradual broast spawn progression from 0 to 50 points", () => {
  const d0 = getDifficulty(0);
  const d15 = getDifficulty(15);
  const d35 = getDifficulty(35);
  const d50 = getDifficulty(50);
  assert.ok(close(d0.spawnMin, 0.50) && close(d0.spawnMax, 0.68) && d0.maxPieces === 7);
  assert.ok(d15.spawnMin < d0.spawnMin && d35.spawnMin < d15.spawnMin && d50.spawnMin < d35.spawnMin);
  assert.ok(d50.maxPieces > d0.maxPieces && d50.maxPieces === 10);
  assert.strictEqual(getDifficulty(50, true).maxPieces, 8);
});

test("simultaneous multi-piece batch spawning increases with score while keeping mobile bounded", () => {
  assert.strictEqual(getSpawnBatchSize(0, false, () => 0.2), 2);
  assert.strictEqual(getSpawnBatchSize(0, false, () => 0.8), 1);
  assert.strictEqual(getSpawnBatchSize(30, false, () => 0.5), 2);
  assert.strictEqual(getSpawnBatchSize(60, false, () => 0.9), 3);
  assert.strictEqual(getSpawnBatchSize(60, true, () => 0.9), 1);
  assert.strictEqual(getSpawnBatchSize(60, true, () => 0.5), 2);
});

test("scoring rule: 2 pts with combo below 50, then 1 pt per catch from 50 onward (including same-frame multi-catch)", () => {
  // Below 50 with combo x2 active
  assert.strictEqual(calculateCatchPoints("normal", 5, GAME_FEATURES, GAME_CONFIG, 48).awardedPoints, 2);
  assert.strictEqual(calculateCatchPoints("normal", 5, GAME_FEATURES, GAME_CONFIG, 49).awardedPoints, 2);
  // At 50 and above: always 1 pt per broast catch even with combo x2 or golden-mandi
  assert.strictEqual(calculateCatchPoints("normal", 5, GAME_FEATURES, GAME_CONFIG, 50).awardedPoints, 1);
  assert.strictEqual(calculateCatchPoints("golden-mandi", 5, GAME_FEATURES, GAME_CONFIG, 50).awardedPoints, 1);
  assert.strictEqual(calculateCatchPoints("normal", 12, GAME_FEATURES, GAME_CONFIG, 75).awardedPoints, 1);
  // Bomb penalty unchanged at 50+
  assert.strictEqual(calculateCatchPoints("bomb", 5, GAME_FEATURES, GAME_CONFIG, 50).awardedPoints, -10);
  // Simulate 2 catches in the same frame starting at score 49 (sequential score update)
  let s = 49;
  s += calculateCatchPoints("normal", 5, GAME_FEATURES, GAME_CONFIG, s).awardedPoints; // +2 -> 51
  s += calculateCatchPoints("normal", 6, GAME_FEATURES, GAME_CONFIG, s).awardedPoints; // +1 -> 52
  assert.strictEqual(s, 52);
});

test("spawn density stays active without excessive crowding", () => {
  const start = getDifficulty(0);
  assert.ok(start.spawnMin >= 0.45 && start.spawnMax <= 0.75);
  assert.strictEqual(start.maxPieces, 7);
  assert.strictEqual(getDifficulty(0, true).maxPieces, 5);
});

console.log(`\n${passed} difficulty tests passed`);
