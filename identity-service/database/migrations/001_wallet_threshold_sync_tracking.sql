-- Durable cross-DB wallet threshold sync tracking on driver_profiles
-- Safe & idempotent for staging/production execution.

ALTER TABLE driver_profiles
    ADD COLUMN IF NOT EXISTS wallet_sync_pending BOOLEAN DEFAULT FALSE;

ALTER TABLE driver_profiles
    ADD COLUMN IF NOT EXISTS wallet_sync_version BIGINT DEFAULT 0;

ALTER TABLE driver_profiles
    ADD COLUMN IF NOT EXISTS wallet_sync_error TEXT;

ALTER TABLE driver_profiles
    ADD COLUMN IF NOT EXISTS wallet_synced_at TIMESTAMP WITH TIME ZONE;

CREATE INDEX IF NOT EXISTS idx_driver_profiles_wallet_sync_pending
    ON driver_profiles(wallet_sync_pending)
    WHERE wallet_sync_pending = TRUE;
