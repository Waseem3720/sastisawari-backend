-- Phase 3 Non-Destructive Subscription Safety Indexes
-- Safe to run on live databases without resetting or deleting existing subscription or wallet data.

CREATE INDEX IF NOT EXISTS idx_driver_subs_active_lookup
    ON driver_subscriptions(driver_user_id, status, expires_at DESC);

CREATE INDEX IF NOT EXISTS idx_mlm_dist_subscription
    ON mlm_fee_distributions(subscription_id);
