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

const OFFER_WEIGHTS = {
  "offer-5-off": 95,
  "offer-10-off": 4,
  "offer-saudi-champagne": 1
};

function getOfferById(offerId) {
  if (!offerId || typeof offerId !== "string") return null;
  return OFFERS.find((o) => o.id === offerId) || null;
}

function pickRandomOffer(randomRollFn) {
  const totalWeight = OFFERS.reduce((sum, offer) => sum + (OFFER_WEIGHTS[offer.id] || 0), 0);
  let roll;
  if (typeof randomRollFn === "function") {
    roll = randomRollFn(totalWeight);
  } else if (typeof require === "function") {
    const crypto = require("node:crypto");
    roll = crypto.randomInt(0, totalWeight);
  } else {
    roll = Math.floor(Math.random() * totalWeight);
  }
  const safeRoll = Math.max(0, Math.min(totalWeight - 1, Number(roll) || 0));
  let cumulative = 0;
  for (const offer of OFFERS) {
    cumulative += OFFER_WEIGHTS[offer.id] || 0;
    if (safeRoll < cumulative) {
      return { ...offer };
    }
  }
  return { ...OFFERS[0] };
}

if (typeof window !== "undefined") {
  window.MOZON_OFFERS = OFFERS;
  window.SOOFI_MANDI_DEMO_OFFERS = OFFERS;
  window.SOOfiMandiOffers = OFFERS;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    OFFERS,
    OFFER_WEIGHTS,
    SOOFI_MANDI_DEMO_OFFERS: OFFERS,
    DEFAULT_OFFER: OFFERS[0],
    getOfferById,
    pickRandomOffer
  };
}
