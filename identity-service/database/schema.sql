-- =====================================================================
-- Database: sastisawari_identity_db
-- Service: Identity Service
-- Description: Central authentication, user identity, KYC, fleet catalog,
--              MLM referral tree, and RBAC management.
-- =====================================================================

-- Required Extensions
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Safe Enum Creation
DO $$ BEGIN
    CREATE TYPE user_role_enum AS ENUM (
        'passenger', 'driver', 'admin', 'dispatcher', 'support', 'accountant', 'manager'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE user_status_enum AS ENUM (
        'active', 'pending', 'suspended', 'deactivated'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE gender_enum AS ENUM (
        'male', 'female', 'other'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE doc_type_enum AS ENUM (
        'cnic_front', 'cnic_back', 'license_front', 'license_back',
        'registration_front', 'registration_back', 'police_certificate', 'profile_photo'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE doc_status_enum AS ENUM (
        'pending', 'approved', 'rejected'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- =====================================================================
-- 1. Core Users Table
-- =====================================================================
CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    phone_number VARCHAR(15) UNIQUE,               -- +923001234567 format (nullable for Google OAuth sign-in)
    email VARCHAR(255) UNIQUE,
    google_sub VARCHAR(255) UNIQUE,                -- Verified Google OpenID Connect 'sub' identifier
    auth_provider VARCHAR(30) DEFAULT 'phone',     -- 'phone', 'google', 'admin'
    is_email_verified BOOLEAN DEFAULT FALSE,
    full_name VARCHAR(100),
    avatar_url VARCHAR(500),
    gender gender_enum,
    date_of_birth DATE,
    primary_role user_role_enum DEFAULT 'passenger',
    status user_status_enum DEFAULT 'active',
    is_phone_verified BOOLEAN DEFAULT FALSE,
    is_driver_verified BOOLEAN DEFAULT FALSE,      -- Approval Gate
    rating_avg NUMERIC(3, 2) DEFAULT 5.00,
    total_trips_completed INT DEFAULT 0,
    referral_code VARCHAR(20) UNIQUE NOT NULL,
    referred_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_users_phone ON users(phone_number);
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_email_lower ON users(LOWER(email)) WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub);
CREATE INDEX IF NOT EXISTS idx_users_referral_code ON users(referral_code);
CREATE INDEX IF NOT EXISTS idx_users_driver_verified ON users(is_driver_verified) WHERE primary_role = 'driver';

-- =====================================================================
-- 2. Driver Profiles Table
-- =====================================================================
CREATE TABLE IF NOT EXISTS driver_profiles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    cnic_number VARCHAR(15) UNIQUE,                -- 13-digit Pakistani CNIC: XXXXX-XXXXXXX-X
    license_number VARCHAR(50) UNIQUE,
    license_expiry_date DATE,
    driver_tier VARCHAR(20) DEFAULT 'Standard',    -- Standard, Bronze, Silver, Gold, Platinum
    acceptance_rate NUMERIC(5, 2) DEFAULT 100.00,
    cancellation_rate NUMERIC(5, 2) DEFAULT 0.00,
    approval_status doc_status_enum DEFAULT 'pending',
    rejection_reason TEXT,
    reviewed_by_admin_id UUID,
    reviewed_at TIMESTAMP WITH TIME ZONE,
    is_online BOOLEAN DEFAULT FALSE,               -- Online presence state flag
    wallet_sync_pending BOOLEAN DEFAULT FALSE,     -- Cross-DB wallet threshold retry flag
    wallet_sync_version BIGINT DEFAULT 0,          -- Monotonic sync version for multi-replica CAS
    wallet_sync_error TEXT,                        -- Last cross-DB wallet sync failure reason
    wallet_synced_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_driver_profiles_user ON driver_profiles(user_id);
CREATE INDEX IF NOT EXISTS idx_driver_approval_status ON driver_profiles(approval_status);

-- =====================================================================
-- 3. Driver KYC & Compliance Documents Table
-- =====================================================================
CREATE TABLE IF NOT EXISTS driver_documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    driver_profile_id UUID NOT NULL REFERENCES driver_profiles(id) ON DELETE CASCADE,
    document_type doc_type_enum NOT NULL,
    document_url VARCHAR(500) NOT NULL,
    status doc_status_enum DEFAULT 'pending',
    rejection_reason TEXT,
    expiry_date DATE,
    verified_at TIMESTAMP WITH TIME ZONE,
    verified_by_admin_id UUID,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_driver_doc UNIQUE (driver_profile_id, document_type)
);

CREATE INDEX IF NOT EXISTS idx_driver_docs_status ON driver_documents(status);

-- =====================================================================
-- 4. Vehicle Catalog (Master Reference Data)
-- =====================================================================
CREATE TABLE IF NOT EXISTS vehicle_types (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code VARCHAR(30) UNIQUE NOT NULL,             -- 'bike', 'rikshaw', 'car', 'premium', 'small_truck', 'large_truck', 'closed_truck'
    title VARCHAR(50) NOT NULL,
    seating_capacity INT NOT NULL,                -- e.g. Bike: 1, Rickshaw: 3, Car: 4
    luggage_capacity_bags INT DEFAULT 0,
    max_weight_kg NUMERIC(8, 2),
    is_active BOOLEAN DEFAULT TRUE,
    icon_url VARCHAR(500),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS vehicle_brands (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(50) UNIQUE NOT NULL,             -- Suzuki, Toyota, Honda, Yamaha, etc.
    logo_url VARCHAR(500),
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS vehicle_models (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    brand_id UUID NOT NULL REFERENCES vehicle_brands(id) ON DELETE CASCADE,
    vehicle_type_id UUID NOT NULL REFERENCES vehicle_types(id) ON DELETE RESTRICT,
    name VARCHAR(50) NOT NULL,                    -- Alto, WagonR, Corolla, Civic, CD70
    engine_capacity_cc INT,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_brand_model UNIQUE (brand_id, name)
);

-- =====================================================================
-- 5. Driver Vehicle Association
-- =====================================================================
CREATE TABLE IF NOT EXISTS driver_vehicles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    driver_profile_id UUID NOT NULL REFERENCES driver_profiles(id) ON DELETE CASCADE,
    vehicle_type_id UUID NOT NULL REFERENCES vehicle_types(id) ON DELETE RESTRICT,
    brand_id UUID NOT NULL REFERENCES vehicle_brands(id) ON DELETE RESTRICT,
    model_id UUID NOT NULL REFERENCES vehicle_models(id) ON DELETE RESTRICT,
    license_plate VARCHAR(20) NOT NULL,
    color VARCHAR(30) NOT NULL,
    model_year INT NOT NULL,
    is_active_vehicle BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_driver_vehicles_driver ON driver_vehicles(driver_profile_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_active_vehicle ON driver_vehicles(driver_profile_id) WHERE is_active_vehicle = TRUE;

-- =====================================================================
-- 6. Multi-Level Marketing (MLM) Referral Hierarchy Table (Closure Table)
-- =====================================================================
CREATE TABLE IF NOT EXISTS driver_referral_tree (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ancestor_driver_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,   -- Upline captain
    descendant_driver_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, -- Downline captain
    depth INT NOT NULL,                                                       -- Level distance (1 = Direct, 2 = Level 2, ... up to 20)
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_referral_tree UNIQUE (ancestor_driver_id, descendant_driver_id)
);

CREATE INDEX IF NOT EXISTS idx_referral_tree_ancestor ON driver_referral_tree(ancestor_driver_id);
CREATE INDEX IF NOT EXISTS idx_referral_tree_descendant ON driver_referral_tree(descendant_driver_id);
CREATE INDEX IF NOT EXISTS idx_referral_tree_depth ON driver_referral_tree(depth);

-- =====================================================================
-- 7. Trusted Emergency Contacts Table
-- =====================================================================
CREATE TABLE IF NOT EXISTS emergency_contacts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    contact_name VARCHAR(100) NOT NULL,
    phone_number VARCHAR(15) NOT NULL,
    relationship VARCHAR(50),
    auto_share_sos BOOLEAN DEFAULT TRUE,
    auto_share_night_trips BOOLEAN DEFAULT FALSE,
    auto_share_intercity BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_emergency_contacts_user ON emergency_contacts(user_id);

-- =====================================================================
-- 8. Role-Based Access Control (RBAC) & Administrative Employees
-- =====================================================================
CREATE TABLE IF NOT EXISTS roles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(50) UNIQUE NOT NULL,             -- 'Super Admin', 'Operations Manager', 'Dispatcher', 'Support Specialist', 'Accountant'
    description TEXT,
    is_protected BOOLEAN DEFAULT FALSE,           -- System roles cannot be deleted
    has_full_access BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS role_permissions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    role_id UUID NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
    module_name VARCHAR(50) NOT NULL,             -- 28 modules (Customer, Driver, Dispatch, SOS, Settings, etc.)
    can_view BOOLEAN DEFAULT FALSE,
    can_create BOOLEAN DEFAULT FALSE,
    can_update BOOLEAN DEFAULT FALSE,
    can_delete BOOLEAN DEFAULT FALSE,
    CONSTRAINT uq_role_module UNIQUE (role_id, module_name)
);

CREATE TABLE IF NOT EXISTS admin_employees (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role_id UUID NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
    password_hash VARCHAR(255) NOT NULL,
    last_login_at TIMESTAMP WITH TIME ZONE,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- =====================================================================
-- 9. OTP Verifications & Admin Dashboard Settings
-- =====================================================================
CREATE TABLE IF NOT EXISTS otp_verifications (
    phone_number VARCHAR(15) PRIMARY KEY,
    otp_code VARCHAR(10) NOT NULL,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_otp_verifications_expires ON otp_verifications(expires_at);

CREATE TABLE IF NOT EXISTS dashboard_resources (
    id UUID PRIMARY KEY,
    resource_type VARCHAR(80) NOT NULL,
    data JSONB NOT NULL,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_dashboard_resources_type ON dashboard_resources(resource_type);

CREATE TABLE IF NOT EXISTS dashboard_settings (
    key VARCHAR(120) PRIMARY KEY,
    value JSONB NOT NULL,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

-- =====================================================================
-- 10. Driver Achievement & Performance Badges
-- =====================================================================
CREATE TABLE IF NOT EXISTS achievement_badges (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    badge_type VARCHAR(20) NOT NULL CHECK (badge_type IN ('performance', 'achievement')),
    name VARCHAR(120) NOT NULL,
    icon VARCHAR(20) DEFAULT '🏆',
    image_url TEXT,
    perks TEXT NOT NULL,
    rides_target INT DEFAULT 0,
    rating_target NUMERIC(3, 2) DEFAULT 0.00,
    earnings_target NUMERIC(12, 2) DEFAULT 0.00,
    cancel_rate_max NUMERIC(5, 2) DEFAULT 0.00,
    category VARCHAR(30),
    threshold_value NUMERIC(12, 2) DEFAULT 0.00,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_achievement_badges_type ON achievement_badges(badge_type);
CREATE INDEX IF NOT EXISTS idx_achievement_badges_active ON achievement_badges(is_active);

CREATE TABLE IF NOT EXISTS driver_achievements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    driver_profile_id UUID NOT NULL REFERENCES driver_profiles(id) ON DELETE CASCADE,
    badge_id UUID NOT NULL REFERENCES achievement_badges(id) ON DELETE CASCADE,
    earned_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_driver_badge UNIQUE (driver_profile_id, badge_id)
);

CREATE INDEX IF NOT EXISTS idx_driver_achievements_driver ON driver_achievements(driver_profile_id);
CREATE INDEX IF NOT EXISTS idx_driver_achievements_badge ON driver_achievements(badge_id);
