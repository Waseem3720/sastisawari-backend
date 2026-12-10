-- Issue 3: Per-ride settlement idempotency guarantees in Payment DB
-- Safe & idempotent for staging/production execution without deleting existing records.

CREATE TABLE IF NOT EXISTS ride_subscription_usages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ride_id UUID UNIQUE NOT NULL,
    subscription_id UUID NOT NULL REFERENCES driver_subscriptions(id) ON DELETE RESTRICT,
    driver_user_id UUID NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_ride_sub_usages_sub
    ON ride_subscription_usages(subscription_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_txns_unique_commission_ride
    ON wallet_transactions(reference_id, category)
    WHERE reference_id IS NOT NULL AND category = 'commission_deduction';

CREATE UNIQUE INDEX IF NOT EXISTS idx_loyalty_txns_unique_ride_earn
    ON loyalty_transactions(customer_user_id, category, reference_id)
    WHERE reference_id IS NOT NULL AND category = 'ride_earn';
