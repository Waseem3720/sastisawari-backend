-- Centralized Wallet Negative Thresholds in Payment DB
-- Safe & idempotent for staging/production execution without altering wallet balances or lock status.

ALTER TABLE platform_financial_settings
    ADD COLUMN IF NOT EXISTS driver_negative_threshold NUMERIC(10, 2) NOT NULL DEFAULT 1000.00;

ALTER TABLE platform_financial_settings
    ADD COLUMN IF NOT EXISTS passenger_negative_threshold NUMERIC(10, 2) NOT NULL DEFAULT 0.00;

DO $$ BEGIN
    ALTER TABLE platform_financial_settings
        ADD CONSTRAINT chk_pfs_driver_neg_threshold_nonneg CHECK (driver_negative_threshold >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    ALTER TABLE platform_financial_settings
        ADD CONSTRAINT chk_pfs_passenger_neg_threshold_nonneg CHECK (passenger_negative_threshold >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

INSERT INTO platform_financial_settings (
    business_model,
    commission_rate_percent,
    cancellation_charge_type,
    cancellation_charge_value,
    cancellation_charge_status,
    min_deposit_amount,
    min_withdrawal_amount,
    driver_negative_threshold,
    passenger_negative_threshold,
    loyalty_points_per_ride,
    loyalty_conversion_rate,
    min_redeemable_points
)
SELECT
    'subscription_only',
    0.00,
    'fix',
    50.00,
    TRUE,
    100.00,
    500.00,
    1000.00,
    0.00,
    10,
    10,
    100
WHERE NOT EXISTS (SELECT 1 FROM platform_financial_settings);
