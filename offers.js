// MOZON — Three-Offer Reward Configuration
const OFFERS = [
  {
    id: "offer-5-off",
    title: "CONGRATULATIONS!",
    badge: "YOU WON",
    highlight: "5% OFF",
    subtitle: "YOUR BILL",
    message: "YOU WON 5% OFF YOUR BILL",
    description: "YOUR BILL",
    condition: "",
    discountPercent: 5,
    minOrderValue: 0,
    brand: "MOZON · GROUP OF RESTAURANTS",
    instructions: "Show this screen to our staff to claim your reward."
  },
  {
    id: "offer-10-off",
    title: "CONGRATULATIONS!",
    badge: "YOU WON",
    highlight: "10% OFF",
    subtitle: "YOUR BILL",
    message: "YOU WON 10% OFF YOUR BILL",
    description: "YOUR BILL",
    condition: "",
    discountPercent: 10,
    minOrderValue: 0,
    brand: "MOZON · GROUP OF RESTAURANTS",
    instructions: "Show this screen to our staff to claim your reward."
  },
  {
    id: "offer-saudi-champagne",
    title: "CONGRATULATIONS!",
    badge: "YOU'VE WON",
    highlight: "A FREE SAUDI CHAMPAGNE!",
    subtitle: "REDEEM YOUR OFFER ON AN ORDER OF ₹2,000 OR ABOVE",
    message: "YOU'VE WON A FREE SAUDI CHAMPAGNE!",
    description: "REDEEM YOUR OFFER ON AN ORDER OF ₹2,000 OR ABOVE",
    condition: "REDEEM YOUR OFFER ON AN ORDER OF ₹2,000 OR ABOVE",
    discountPercent: 0,
    minOrderValue: 2000,
    brand: "MOZON · GROUP OF RESTAURANTS",
    instructions: "Show this screen to our staff to claim your reward."
  }
];

function getOfferById(offerId) {
  if (!offerId || typeof offerId !== "string") return null;
  return OFFERS.find((o) => o.id === offerId) || null;
}

function pickRandomOffer(randomIndexFn) {
  let idx;
  if (typeof randomIndexFn === "function") {
    idx = randomIndexFn(OFFERS.length);
  } else if (typeof require === "function") {
    const crypto = require("node:crypto");
    idx = crypto.randomInt(0, OFFERS.length);
  } else {
    idx = Math.floor(Math.random() * OFFERS.length);
  }
  const safeIdx = Math.max(0, Math.min(OFFERS.length - 1, Number(idx) || 0));
  return { ...OFFERS[safeIdx] };
}

if (typeof window !== "undefined") {
  window.MOZON_OFFERS = OFFERS;
  window.SOOFI_MANDI_DEMO_OFFERS = OFFERS;
  window.SOOfiMandiOffers = OFFERS;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    OFFERS,
    SOOFI_MANDI_DEMO_OFFERS: OFFERS,
    DEFAULT_OFFER: OFFERS[0],
    getOfferById,
    pickRandomOffer
  };
}
