-- Driver saved bank/payout account details (for Driver App & Admin Dashboard Bank tab)
-- Safe & idempotent for local, staging, and production execution.

CREATE TABLE IF NOT EXISTS driver_bank_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    driver_user_id UUID UNIQUE NOT NULL,
    bank_name VARCHAR(100) NOT NULL,
    account_title VARCHAR(100) NOT NULL,
    account_number VARCHAR(50),
    iban VARCHAR(50),
    branch VARCHAR(120),
    is_verified BOOLEAN DEFAULT FALSE,
    verified_by_admin_id UUID,
    verified_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_driver_bank_accounts_driver ON driver_bank_accounts(driver_user_id);
