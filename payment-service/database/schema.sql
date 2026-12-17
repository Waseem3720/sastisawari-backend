-- =====================================================================
-- Database: sastisawari_payment_db
-- Service: Payment Service
-- Description: Digital wallets, immutable transaction ledger, Pakistani gateways
--              (JazzCash, EasyPaisa, Cash), driver subscription plans,
--              MLM fee distribution, payouts, loyalty program, and taxes.
-- =====================================================================

-- Required Extensions
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Safe Enum Creation
DO $$ BEGIN
    CREATE TYPE user_type_enum AS ENUM (
        'passenger', 'driver'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE wallet_txn_type_enum AS ENUM (
        'credit', 'debit'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE wallet_txn_category_enum AS ENUM (
        'deposit', 'ride_payment', 'ride_fare_earning', 'commission_deduction',
        'subscription_fee', 'mlm_referral_credit', 'passenger_referral_reward',
        'withdrawal_payout', 'cancellation_penalty', 'loyalty_conversion',
        'admin_manual_adjustment'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE payment_gateway_enum AS ENUM (
        'easypaisa', 'jazzcash', 'cash', 'wallet'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE payment_status_enum AS ENUM (
        'pending', 'completed', 'failed', 'refunded'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE payout_status_enum AS ENUM (
        'pending', 'approved', 'rejected'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE payout_method_enum AS ENUM (
        'jazzcash', 'easypaisa', 'bank_transfer'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE subscription_status_enum AS ENUM (
        'active', 'expired', 'cancelled'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE business_model_enum AS ENUM (
        'subscription_only', 'commission', 'hybrid'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- =====================================================================
-- 1. Digital In-App Wallets Table
-- =====================================================================
CREATE TABLE IF NOT EXISTS wallets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID UNIQUE NOT NULL,                  -- Reference to Identity Service User
    user_type user_type_enum NOT NULL,
    current_balance NUMERIC(12, 2) DEFAULT 0.00,
    currency VARCHAR(5) DEFAULT 'PKR',
    negative_threshold NUMERIC(10, 2) DEFAULT 0.00,-- Maximum allowed negative balance before lockout
    is_locked BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_wallets_user ON wallets(user_id);

-- =====================================================================
-- 2. Immutable Wallet Transactions Ledger Table
-- =====================================================================
CREATE TABLE IF NOT EXISTS wallet_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    wallet_id UUID NOT NULL REFERENCES wallets(id) ON DELETE RESTRICT,
    amount NUMERIC(12, 2) NOT NULL,                -- Always positive; debit/credit indicated by txn_type
    txn_type wallet_txn_type_enum NOT NULL,
    category wallet_txn_category_enum NOT NULL,
    balance_before NUMERIC(12, 2) NOT NULL,
    balance_after NUMERIC(12, 2) NOT NULL,
    reference_id VARCHAR(100),                     -- External Ride ID, Payout ID, or Gateway Ref
    description TEXT NOT NULL,
    authorized_by_admin_id UUID,                   -- Identity Service Admin if manual adjustment
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_wallet_txns_wallet ON wallet_transactions(wallet_id);
CREATE INDEX IF NOT EXISTS idx_wallet_txns_category ON wallet_transactions(category);
CREATE INDEX IF NOT EXISTS idx_wallet_txns_created_at ON wallet_transactions(created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_txns_unique_commission_ride
    ON wallet_transactions(reference_id, category)
    WHERE reference_id IS NOT NULL AND category = 'commission_deduction';

-- =====================================================================
-- 3. Payment Gateway Configuration & Audit
-- =====================================================================
CREATE TABLE IF NOT EXISTS payment_gateway_configs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    gateway payment_gateway_enum UNIQUE NOT NULL,
    store_id VARCHAR(100),                         -- EasyPaisa Store ID / JazzCash Merchant ID
    username VARCHAR(100),
    password_hash TEXT,
    integrity_salt TEXT,
    account_number VARCHAR(50),
    disbursement_url VARCHAR(500),
    is_active BOOLEAN DEFAULT TRUE,
    is_sandbox BOOLEAN DEFAULT TRUE,
    last_tested_at TIMESTAMPTZ,
    last_test_status VARCHAR(30),
    last_test_error TEXT,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- =====================================================================
-- 4. Online Payment Transactions (EasyPaisa / JazzCash / Cash Gateway Logs)
-- =====================================================================
CREATE TABLE IF NOT EXISTS payment_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ride_id UUID,                                  -- Reference to Ride Management Service
    user_id UUID NOT NULL,                         -- Reference to Identity Service
    gateway payment_gateway_enum NOT NULL,
    amount NUMERIC(10, 2) NOT NULL,
    gateway_txn_ref VARCHAR(100),                  -- JazzCash / EasyPaisa returned transaction ID
    status payment_status_enum DEFAULT 'pending',
    raw_gateway_response JSONB,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_payment_txns_ride ON payment_transactions(ride_id);
CREATE INDEX IF NOT EXISTS idx_payment_txns_status ON payment_transactions(status);

-- =====================================================================
-- 5. Driver Subscription Plans Catalog
-- =====================================================================
CREATE TABLE IF NOT EXISTS subscription_plans (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(100) NOT NULL,                   -- 'Daily Pass', 'Weekly Pro', 'Monthly Unlimited'
    description TEXT,
    price_pkr NUMERIC(10, 2) NOT NULL,
    duration_days INT NOT NULL,                   -- 1, 7, 30 (-1 for unlimited)
    duration_hours INT,                           -- 24 for daily pass
    max_bookings INT NOT NULL,                    -- -1 for unlimited
    plan_type VARCHAR(20) DEFAULT 'paid',         -- 'free', 'paid', 'promotional'
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- =====================================================================
-- 6. Driver Active & Historical Subscriptions
-- =====================================================================
CREATE TABLE IF NOT EXISTS driver_subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    driver_user_id UUID NOT NULL,                  -- Reference to Identity Service
    plan_id UUID NOT NULL REFERENCES subscription_plans(id) ON DELETE RESTRICT,
    payment_method VARCHAR(20) NOT NULL,          -- 'wallet', 'cash', 'card'
    price_paid NUMERIC(10, 2) NOT NULL,
    bookings_used INT DEFAULT 0,
    starts_at TIMESTAMP WITH TIME ZONE NOT NULL,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    status subscription_status_enum DEFAULT 'active',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_driver_subs_driver ON driver_subscriptions(driver_user_id);
CREATE INDEX IF NOT EXISTS idx_driver_subs_status ON driver_subscriptions(status);
CREATE INDEX IF NOT EXISTS idx_driver_subs_active_lookup ON driver_subscriptions(driver_user_id, status, expires_at DESC);

CREATE TABLE IF NOT EXISTS ride_subscription_usages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ride_id UUID UNIQUE NOT NULL,
    subscription_id UUID NOT NULL REFERENCES driver_subscriptions(id) ON DELETE RESTRICT,
    driver_user_id UUID NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_ride_sub_usages_sub ON ride_subscription_usages(subscription_id);

-- =====================================================================
-- 7. Driver Payout / Withdrawal Requests Queue
-- =====================================================================
CREATE TABLE IF NOT EXISTS payout_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    driver_user_id UUID NOT NULL,                  -- Reference to Identity Service
    amount NUMERIC(10, 2) NOT NULL,
    payout_method payout_method_enum NOT NULL,
    bank_name VARCHAR(100),
    account_title VARCHAR(100) NOT NULL,
    account_number_iban VARCHAR(50) NOT NULL,
    status payout_status_enum DEFAULT 'pending',
    rejection_reason TEXT,
    provider_transfer_ref VARCHAR(120),
    reconciliation_status VARCHAR(30) DEFAULT 'unreconciled',
    raw_provider_response JSONB,
    processed_by_admin_id UUID,
    processed_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_payout_requests_driver ON payout_requests(driver_user_id);
CREATE INDEX IF NOT EXISTS idx_payout_requests_status ON payout_requests(status);

-- =====================================================================
-- 7b. Driver Saved Bank Accounts
-- =====================================================================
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

-- =====================================================================
-- 8. Multi-Level Marketing (MLM) Fee Distribution Ledger
-- =====================================================================
CREATE TABLE IF NOT EXISTS mlm_fee_distributions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subscription_id UUID NOT NULL REFERENCES driver_subscriptions(id) ON DELETE RESTRICT,
    source_driver_user_id UUID NOT NULL,           -- Captain who paid the daily fee
    beneficiary_user_id UUID NOT NULL,             -- Upline captain or referring passenger
    depth_level INT NOT NULL,                      -- Level 1 to 20
    distributed_amount NUMERIC(10, 2) NOT NULL,
    qualification_status VARCHAR(30) DEFAULT 'qualified', -- 'qualified', 'withheld_inactive_rides'
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_mlm_dist_beneficiary ON mlm_fee_distributions(beneficiary_user_id);
CREATE INDEX IF NOT EXISTS idx_mlm_dist_subscription ON mlm_fee_distributions(subscription_id);

-- =====================================================================
-- 9. Customer Loyalty Program Tables
-- =====================================================================
CREATE TABLE IF NOT EXISTS customer_loyalty_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_user_id UUID UNIQUE NOT NULL,         -- Reference to Identity Service
    points_balance INT DEFAULT 0,
    lifetime_points_earned INT DEFAULT 0,
    lifetime_points_redeemed INT DEFAULT 0,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS loyalty_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_user_id UUID NOT NULL,
    points INT NOT NULL,                          -- Positive for earn, negative for redeem
    category VARCHAR(30) NOT NULL,                -- 'ride_earn', 'wallet_conversion', 'manual_bonus'
    reference_id VARCHAR(100),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_loyalty_txns_unique_ride_earn
    ON loyalty_transactions(customer_user_id, category, reference_id)
    WHERE reference_id IS NOT NULL AND category = 'ride_earn';

-- =====================================================================
-- 10. Commercial Rules, Thresholds & Taxation
-- =====================================================================
CREATE TABLE IF NOT EXISTS platform_financial_settings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    business_model business_model_enum DEFAULT 'subscription_only',
    commission_rate_percent NUMERIC(5, 2) DEFAULT 0.00,
    cancellation_charge_type VARCHAR(10) DEFAULT 'fix', -- 'fix', 'percentage'
    cancellation_charge_value NUMERIC(10, 2) DEFAULT 50.00,
    cancellation_charge_status BOOLEAN DEFAULT TRUE,
    min_deposit_amount NUMERIC(10, 2) DEFAULT 100.00,
    min_withdrawal_amount NUMERIC(10, 2) DEFAULT 500.00,
    driver_negative_threshold NUMERIC(10, 2) NOT NULL DEFAULT 1000.00,
    passenger_negative_threshold NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    loyalty_points_per_ride INT DEFAULT 10,
    loyalty_conversion_rate INT DEFAULT 10,       -- 10 points = 1 PKR
    min_redeemable_points INT DEFAULT 100,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS provincial_taxes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    province_code VARCHAR(10) UNIQUE NOT NULL,    -- 'PRA' (Punjab), 'SRB' (Sindh), 'KPRA' (KPK), 'BRA' (Balochistan)
    authority_name VARCHAR(100) NOT NULL,
    tax_rate_percentage NUMERIC(5, 2) NOT NULL,
    is_active BOOLEAN DEFAULT TRUE
);
