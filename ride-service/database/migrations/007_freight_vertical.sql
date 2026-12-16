-- =====================================================================
-- Migration 007: Freight & Cargo Vertical Settings, Vehicle/Zone Fares,
-- Capacity Constraints, POP/POD, Waiting/Demurrage, Receiver-Pays COD,
-- and Failed Delivery / Retry / Return-to-Origin Lifecycle.
-- Strictly isolated to Freight tables & columns (safe & idempotent).
-- =====================================================================

ALTER TYPE freight_vehicle_enum ADD VALUE IF NOT EXISTS 'heavy_truck_l';

-- 1. Freight Service Configuration & Operational Rules
CREATE TABLE IF NOT EXISTS freight_settings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    singleton_key VARCHAR(20) UNIQUE NOT NULL DEFAULT 'default',
    service_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    bidding_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    fixed_price_auto_accept BOOLEAN NOT NULL DEFAULT FALSE,
    search_timer_seconds INT NOT NULL DEFAULT 120 CHECK (search_timer_seconds >= 15 AND search_timer_seconds <= 3600),
    advance_booking_min_minutes INT NOT NULL DEFAULT 0 CHECK (advance_booking_min_minutes >= 0 AND advance_booking_min_minutes <= 43200),
    pickup_otp_required BOOLEAN NOT NULL DEFAULT FALSE,
    pickup_photo_required BOOLEAN NOT NULL DEFAULT FALSE,
    delivery_otp_required BOOLEAN NOT NULL DEFAULT TRUE,
    pod_photo_required BOOLEAN NOT NULL DEFAULT FALSE,
    otp_max_attempts INT NOT NULL DEFAULT 5 CHECK (otp_max_attempts >= 1 AND otp_max_attempts <= 20),
    otp_lockout_minutes INT NOT NULL DEFAULT 15 CHECK (otp_lockout_minutes >= 1 AND otp_lockout_minutes <= 1440),
    max_loaders INT NOT NULL DEFAULT 4 CHECK (max_loaders >= 0 AND max_loaders <= 10),
    loader_rate_per_person NUMERIC(10, 2) NOT NULL DEFAULT 500.00 CHECK (loader_rate_per_person >= 0),
    closed_body_surcharge NUMERIC(10, 2) NOT NULL DEFAULT 400.00 CHECK (closed_body_surcharge >= 0),
    passenger_assist_fee NUMERIC(10, 2) NOT NULL DEFAULT 300.00 CHECK (passenger_assist_fee >= 0),
    extra_stop_fee NUMERIC(10, 2) NOT NULL DEFAULT 250.00 CHECK (extra_stop_fee >= 0),
    waiting_free_minutes INT NOT NULL DEFAULT 15 CHECK (waiting_free_minutes >= 0),
    waiting_charge_per_min NUMERIC(10, 2) NOT NULL DEFAULT 15.00 CHECK (waiting_charge_per_min >= 0),
    fragile_surcharge NUMERIC(10, 2) NOT NULL DEFAULT 200.00 CHECK (fragile_surcharge >= 0),
    insurance_percent NUMERIC(5, 2) NOT NULL DEFAULT 1.00 CHECK (insurance_percent >= 0 AND insurance_percent <= 50),
    max_declared_value NUMERIC(12, 2) NOT NULL DEFAULT 500000.00 CHECK (max_declared_value >= 0),
    max_weight_kg NUMERIC(10, 2) NOT NULL DEFAULT 10000.00 CHECK (max_weight_kg > 0),
    receiver_pays_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    cod_fee NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (cod_fee >= 0),
    max_delivery_attempts INT NOT NULL DEFAULT 2 CHECK (max_delivery_attempts >= 1 AND max_delivery_attempts <= 10),
    retry_fee NUMERIC(10, 2) NOT NULL DEFAULT 300.00 CHECK (retry_fee >= 0),
    return_to_origin_fee_percent NUMERIC(5, 2) NOT NULL DEFAULT 50.00 CHECK (return_to_origin_fee_percent >= 0 AND return_to_origin_fee_percent <= 200),
    return_to_origin_min_fee NUMERIC(10, 2) NOT NULL DEFAULT 300.00 CHECK (return_to_origin_min_fee >= 0),
    default_min_bid_below_percent NUMERIC(5, 2) NOT NULL DEFAULT 10.00 CHECK (default_min_bid_below_percent >= 0 AND default_min_bid_below_percent <= 100),
    night_surcharge_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    night_start_hour INT NOT NULL DEFAULT 22 CHECK (night_start_hour >= 0 AND night_start_hour <= 23),
    night_end_hour INT NOT NULL DEFAULT 5 CHECK (night_end_hour >= 0 AND night_end_hour <= 23),
    allowed_vehicle_codes JSONB NOT NULL DEFAULT '["rickshaw_xs","small_truck_s","medium_truck_m","large_truck_l","closed_truck"]'::jsonb,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO freight_settings (singleton_key)
VALUES ('default')
ON CONFLICT (singleton_key) DO NOTHING;

-- 2. Global Freight Vehicle Fares (Citywide Category Rules)
CREATE TABLE IF NOT EXISTS freight_vehicle_fares (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    vehicle_type_code VARCHAR(30) UNIQUE NOT NULL,
    base_fare NUMERIC(10, 2) NOT NULL DEFAULT 1200.00 CHECK (base_fare >= 0),
    min_distance_km NUMERIC(8, 2) NOT NULL DEFAULT 5.00 CHECK (min_distance_km >= 0),
    min_fare NUMERIC(10, 2) NOT NULL DEFAULT 1500.00 CHECK (min_fare >= 0),
    per_km_rate NUMERIC(10, 2) NOT NULL DEFAULT 80.00 CHECK (per_km_rate >= 0),
    per_minute_rate NUMERIC(10, 2) NOT NULL DEFAULT 5.00 CHECK (per_minute_rate >= 0),
    loader_rate_per_person NUMERIC(10, 2) NOT NULL DEFAULT 500.00 CHECK (loader_rate_per_person >= 0),
    closed_body_surcharge NUMERIC(10, 2) NOT NULL DEFAULT 400.00 CHECK (closed_body_surcharge >= 0),
    night_surcharge_flat NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (night_surcharge_flat >= 0),
    max_weight_kg_override NUMERIC(10, 2) CHECK (max_weight_kg_override IS NULL OR max_weight_kg_override > 0),
    max_volume_cbm NUMERIC(8, 2) CHECK (max_volume_cbm IS NULL OR max_volume_cbm > 0),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO freight_vehicle_fares (
    vehicle_type_code, base_fare, min_distance_km, min_fare, per_km_rate,
    per_minute_rate, loader_rate_per_person, closed_body_surcharge,
    max_weight_kg_override, max_volume_cbm, is_active
) VALUES
    ('rickshaw_xs', 600.00, 3.00, 800.00, 45.00, 3.00, 400.00, 200.00, 300.00, 2.00, TRUE),
    ('small_truck_s', 1200.00, 5.00, 1500.00, 80.00, 5.00, 500.00, 400.00, 1000.00, 5.50, TRUE),
    ('medium_truck_m', 2200.00, 5.00, 2800.00, 120.00, 7.00, 650.00, 600.00, 3000.00, 14.00, TRUE),
    ('large_truck_l', 4000.00, 5.00, 5000.00, 180.00, 10.00, 800.00, 800.00, 7000.00, 28.00, TRUE),
    ('closed_truck', 2800.00, 5.00, 3500.00, 150.00, 8.00, 650.00, 0.00, 5000.00, 20.00, TRUE)
ON CONFLICT (vehicle_type_code) DO NOTHING;

-- 3. Dedicated Freight Zone Fare Overrides (Isolated from Cab zone_fare_configs)
CREATE TABLE IF NOT EXISTS freight_zone_fares (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    zone_id UUID NOT NULL REFERENCES operational_zones(id) ON DELETE CASCADE,
    vehicle_type_code VARCHAR(30) NOT NULL,
    base_fare NUMERIC(10, 2) NOT NULL DEFAULT 1200.00 CHECK (base_fare >= 0),
    min_distance_km NUMERIC(8, 2) NOT NULL DEFAULT 5.00 CHECK (min_distance_km >= 0),
    min_fare NUMERIC(10, 2) NOT NULL DEFAULT 1500.00 CHECK (min_fare >= 0),
    per_km_rate NUMERIC(10, 2) NOT NULL DEFAULT 80.00 CHECK (per_km_rate >= 0),
    per_minute_rate NUMERIC(10, 2) NOT NULL DEFAULT 5.00 CHECK (per_minute_rate >= 0),
    loader_rate_per_person NUMERIC(10, 2) NOT NULL DEFAULT 500.00 CHECK (loader_rate_per_person >= 0),
    closed_body_surcharge NUMERIC(10, 2) NOT NULL DEFAULT 400.00 CHECK (closed_body_surcharge >= 0),
    night_surcharge_flat NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (night_surcharge_flat >= 0),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_freight_zone_vehicle_fare UNIQUE (zone_id, vehicle_type_code)
);

-- 4. Extend freight_booking_details with Cargo Specs, Pricing Snapshots, POP/POD, COD, Wait & Returns
ALTER TABLE freight_booking_details
    ADD COLUMN IF NOT EXISTS cargo_type VARCHAR(80),
    ADD COLUMN IF NOT EXISTS weight_kg NUMERIC(10, 2),
    ADD COLUMN IF NOT EXISTS dimensions_cm VARCHAR(60),
    ADD COLUMN IF NOT EXISTS packages_count INT NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS is_fragile BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS declared_value NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS insurance_requested BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS special_instructions TEXT,
    ADD COLUMN IF NOT EXISTS sender_name VARCHAR(100),
    ADD COLUMN IF NOT EXISTS sender_phone_masked VARCHAR(25),
    ADD COLUMN IF NOT EXISTS receiver_name VARCHAR(100),
    ADD COLUMN IF NOT EXISTS receiver_phone_masked VARCHAR(25),
    ADD COLUMN IF NOT EXISTS receiver_pays BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS payment_responsibility VARCHAR(20) NOT NULL DEFAULT 'sender',
    ADD COLUMN IF NOT EXISTS cod_amount NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS cod_collected BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS cod_collected_amount NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS cod_collected_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS zone_id UUID REFERENCES operational_zones(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS zone_name VARCHAR(100),
    ADD COLUMN IF NOT EXISTS pricing_source VARCHAR(30) NOT NULL DEFAULT 'vehicle_default',
    ADD COLUMN IF NOT EXISTS recommended_fare NUMERIC(10, 2),
    ADD COLUMN IF NOT EXISTS min_allowed_fare NUMERIC(10, 2),
    ADD COLUMN IF NOT EXISTS extra_stops_charge NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS closed_body_surcharge NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS passenger_assist_charge NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS waiting_charge_per_min NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS actual_waiting_mins INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS waiting_surcharge NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS fare_breakdown JSONB,
    ADD COLUMN IF NOT EXISTS pickup_otp_required BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS pickup_verified_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS pickup_otp_failed_attempts INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS pickup_otp_locked_until TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS pickup_photo_required BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS pickup_photo_url VARCHAR(500),
    ADD COLUMN IF NOT EXISTS delivery_otp_required BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS confirmation_pin VARCHAR(4),
    ADD COLUMN IF NOT EXISTS delivery_verified_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS delivery_otp_failed_attempts INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS delivery_otp_locked_until TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS pod_photo_required BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS pod_photo_url VARCHAR(500),
    ADD COLUMN IF NOT EXISTS pod_uploaded_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS pod_latitude NUMERIC(10, 7),
    ADD COLUMN IF NOT EXISTS pod_longitude NUMERIC(10, 7),
    ADD COLUMN IF NOT EXISTS recipient_confirmed_name VARCHAR(100),
    ADD COLUMN IF NOT EXISTS recipient_relationship VARCHAR(50),
    ADD COLUMN IF NOT EXISTS delivery_notes TEXT,
    ADD COLUMN IF NOT EXISTS freight_status VARCHAR(35) NOT NULL DEFAULT 'pending_pickup',
    ADD COLUMN IF NOT EXISTS delivery_attempt_count INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS max_delivery_attempts INT NOT NULL DEFAULT 2,
    ADD COLUMN IF NOT EXISTS failed_reason TEXT,
    ADD COLUMN IF NOT EXISTS failed_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS return_initiated_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS return_completed_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS return_fare NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS return_otp VARCHAR(4),
    ADD COLUMN IF NOT EXISTS return_otp_failed_attempts INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS return_otp_locked_until TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS return_confirmed_to VARCHAR(100),
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX IF NOT EXISTS idx_freight_booking_status ON freight_booking_details (freight_status);
CREATE INDEX IF NOT EXISTS idx_freight_booking_vehicle ON freight_booking_details (vehicle_category);
CREATE INDEX IF NOT EXISTS idx_freight_zone_fares_lookup ON freight_zone_fares (zone_id, LOWER(TRIM(vehicle_type_code)), is_active);
