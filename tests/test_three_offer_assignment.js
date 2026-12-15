/**
 * Three-offer random reward assignment & offer catalog tests.
 * No database or browser needed:  node tests/test_three_offer_assignment.js
 */
const assert = require("node:assert/strict");
const { OFFERS, OFFER_WEIGHTS, getOfferById, pickRandomOffer } = require("../offers");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

console.log("Three-offer random reward assignment");

test("defines all three offers with exact required wording and values", () => {
  assert.equal(OFFERS.length, 3);

  const o1 = getOfferById("offer-5-off");
  assert.ok(o1);
  assert.equal(o1.title, "CONGRATULATIONS!");
  assert.equal(o1.message, "YOU WON 5% OFF YOUR BILL");
  assert.equal(o1.discountPercent, 5);
  assert.equal(o1.minOrderValue, 0);

  const o2 = getOfferById("offer-10-off");
  assert.ok(o2);
  assert.equal(o2.title, "CONGRATULATIONS!");
  assert.equal(o2.message, "YOU WON 10% OFF YOUR BILL");
  assert.equal(o2.discountPercent, 10);
  assert.equal(o2.minOrderValue, 0);

  const o3 = getOfferById("offer-saudi-champagne");
  assert.ok(o3);
  assert.equal(o3.title, "CONGRATULATIONS!");
  assert.equal(o3.message, "YOU'VE WON A FREE SAUDI CHAMPAGNE!");
  assert.equal(o3.condition, "REDEEM YOUR OFFER ON AN ORDER OF ₹2,000 OR ABOVE");
  assert.equal(o3.minOrderValue, 2000);
});

test("probabilities total 100% and all three offers can be assigned at exact boundaries", () => {
  const total = OFFERS.reduce((sum, o) => sum + (OFFER_WEIGHTS[o.id] || 0), 0);
  assert.equal(total, 100);
  assert.equal(pickRandomOffer(() => 0).id, "offer-5-off");
  assert.equal(pickRandomOffer(() => 94).id, "offer-5-off");
  assert.equal(pickRandomOffer(() => 95).id, "offer-10-off");
  assert.equal(pickRandomOffer(() => 98).id, "offer-10-off");
  assert.equal(pickRandomOffer(() => 99).id, "offer-saudi-champagne");
});

test("random assignment follows 95% / 4% / 1% weighted probability across all three offers", () => {
  const counts = { "offer-5-off": 0, "offer-10-off": 0, "offer-saudi-champagne": 0 };
  const N = 10000;
  for (let i = 0; i < N; i++) {
    const picked = pickRandomOffer();
    assert.ok(Object.prototype.hasOwnProperty.call(counts, picked.id), `Unexpected offer id: ${picked.id}`);
    counts[picked.id]++;
  }
  const s5 = counts["offer-5-off"] / N;
  const s10 = counts["offer-10-off"] / N;
  const sChamp = counts["offer-saudi-champagne"] / N;
  assert.ok(s5 > 0.93 && s5 < 0.97, `Expected ~95% for offer-5-off, got ${(s5 * 100).toFixed(1)}%`);
  assert.ok(s10 > 0.025 && s10 < 0.055, `Expected ~4% for offer-10-off, got ${(s10 * 100).toFixed(1)}%`);
  assert.ok(sChamp > 0.004 && sChamp < 0.020, `Expected ~1% for offer-saudi-champagne, got ${(sChamp * 100).toFixed(2)}%`);
});

test("getOfferById returns null for unknown or manipulated offer IDs", () => {
  assert.equal(getOfferById("offer-free-anything"), null);
  assert.equal(getOfferById(""), null);
  assert.equal(getOfferById(null), null);
});

console.log(`\n${passed} three-offer tests passed`);
