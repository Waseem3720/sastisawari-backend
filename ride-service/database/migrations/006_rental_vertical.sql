-- =====================================================================
-- Migration 006: Rental Vertical Settings, Package Extensions & Booking Snapshots
-- Strictly isolated to Rental tables and columns (idempotent & safe)
-- =====================================================================

-- 1. Rental Service Configuration & Operational Rules Table
CREATE TABLE IF NOT EXISTS rental_settings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    singleton_key VARCHAR(20) UNIQUE NOT NULL DEFAULT 'default',
    service_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    bidding_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    search_timer_seconds INT NOT NULL DEFAULT 120 CHECK (search_timer_seconds >= 15 AND search_timer_seconds <= 3600),
    min_booked_hours INT NOT NULL DEFAULT 1 CHECK (min_booked_hours >= 1 AND min_booked_hours <= 168),
    max_booked_hours INT NOT NULL DEFAULT 24 CHECK (max_booked_hours >= 1 AND max_booked_hours <= 720),
    overtime_grace_minutes INT NOT NULL DEFAULT 10 CHECK (overtime_grace_minutes >= 0 AND overtime_grace_minutes <= 120),
    default_min_bid_below_percent NUMERIC(5, 2) NOT NULL DEFAULT 10.00 CHECK (default_min_bid_below_percent >= 0 AND default_min_bid_below_percent <= 100),
    allow_with_driver BOOLEAN NOT NULL DEFAULT TRUE,
    allow_self_drive BOOLEAN NOT NULL DEFAULT FALSE,
    require_destination_address BOOLEAN NOT NULL DEFAULT FALSE,
    cancellation_free_window_mins INT NOT NULL DEFAULT 60 CHECK (cancellation_free_window_mins >= 0),
    advance_booking_min_minutes INT NOT NULL DEFAULT 0 CHECK (advance_booking_min_minutes >= 0),
    allowed_vehicle_codes JSONB NOT NULL DEFAULT '["rikshaw","car","premium"]'::jsonb,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO rental_settings (singleton_key)
VALUES ('default')
ON CONFLICT (singleton_key) DO NOTHING;

-- 2. Extend rental_packages for descriptions, chauffeur/self-drive options, and updated_at
ALTER TABLE rental_packages
    ADD COLUMN IF NOT EXISTS description TEXT,
    ADD COLUMN IF NOT EXISTS with_driver_available BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS self_drive_available BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX IF NOT EXISTS idx_rental_packages_vehicle_active
    ON rental_packages (LOWER(TRIM(vehicle_type_code)), is_active);

-- 3. Extend rental_booking_details with immutable booking-time pricing snapshots
ALTER TABLE rental_booking_details
    ADD COLUMN IF NOT EXISTS package_title VARCHAR(100),
    ADD COLUMN IF NOT EXISTS base_fare NUMERIC(10, 2),
    ADD COLUMN IF NOT EXISTS included_hours INT,
    ADD COLUMN IF NOT EXISTS included_distance_km INT,
    ADD COLUMN IF NOT EXISTS extra_km_fare NUMERIC(10, 2),
    ADD COLUMN IF NOT EXISTS extra_hour_fare NUMERIC(10, 2),
    ADD COLUMN IF NOT EXISTS recommended_fare NUMERIC(10, 2),
    ADD COLUMN IF NOT EXISTS min_allowed_fare NUMERIC(10, 2),
    ADD COLUMN IF NOT EXISTS fare_breakdown JSONB,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
