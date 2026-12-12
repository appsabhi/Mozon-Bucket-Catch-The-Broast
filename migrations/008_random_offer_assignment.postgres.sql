-- Three-offer random reward assignment & full offer persistence
ALTER TABLE leaderboard
  ADD COLUMN IF NOT EXISTS assigned_offer_id VARCHAR(64);

ALTER TABLE offer_claims
  ADD COLUMN IF NOT EXISTS offer_message TEXT,
  ADD COLUMN IF NOT EXISTS offer_condition TEXT,
  ADD COLUMN IF NOT EXISTS discount_percent INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS min_order_value INTEGER NOT NULL DEFAULT 0;
