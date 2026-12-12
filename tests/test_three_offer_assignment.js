/**
 * Three-offer random reward assignment & offer catalog tests.
 * No database or browser needed:  node tests/test_three_offer_assignment.js
 */
const assert = require("node:assert/strict");
const { OFFERS, getOfferById, pickRandomOffer } = require("../offers");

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

test("all three offers can be assigned", () => {
  const seen = new Set();
  for (let i = 0; i < 3; i++) {
    const picked = pickRandomOffer(() => i);
    seen.add(picked.id);
  }
  assert.equal(seen.size, 3);
});

test("random assignment follows approximately equal probability across all three offers", () => {
  const counts = { "offer-5-off": 0, "offer-10-off": 0, "offer-saudi-champagne": 0 };
  const N = 3000;
  for (let i = 0; i < N; i++) {
    const picked = pickRandomOffer();
    assert.ok(Object.prototype.hasOwnProperty.call(counts, picked.id), `Unexpected offer id: ${picked.id}`);
    counts[picked.id]++;
  }
  for (const [id, count] of Object.entries(counts)) {
    const share = count / N;
    assert.ok(share > 0.28 && share < 0.39, `Expected ~33.3% for ${id}, got ${(share * 100).toFixed(1)}%`);
  }
});

test("getOfferById returns null for unknown or manipulated offer IDs", () => {
  assert.equal(getOfferById("offer-free-anything"), null);
  assert.equal(getOfferById(""), null);
  assert.equal(getOfferById(null), null);
});

console.log(`\n${passed} three-offer tests passed`);
