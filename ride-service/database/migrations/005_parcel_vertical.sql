-- Parcel / Courier Vertical: Enum fix (heavy_30kg), dedicated pricing/settings tables,
-- separated Pickup vs Delivery OTP + lockout, POD, COD/Payer tracking, and Failed/Retry/RTS lifecycle.
-- Safe & idempotent for staging/production execution.

ALTER TYPE parcel_weight_tier_enum ADD VALUE IF NOT EXISTS 'heavy_30kg';

CREATE TABLE IF NOT EXISTS parcel_settings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    singleton_key VARCHAR(20) UNIQUE NOT NULL DEFAULT 'default',
    service_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    bidding_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    search_timer_seconds INT NOT NULL DEFAULT 120 CHECK (search_timer_seconds >= 15),
    pickup_otp_required BOOLEAN NOT NULL DEFAULT FALSE,
    delivery_otp_required BOOLEAN NOT NULL DEFAULT TRUE,
    pod_photo_required BOOLEAN NOT NULL DEFAULT FALSE,
    otp_max_attempts INT NOT NULL DEFAULT 5 CHECK (otp_max_attempts >= 1 AND otp_max_attempts <= 20),
    otp_lockout_minutes INT NOT NULL DEFAULT 15 CHECK (otp_lockout_minutes >= 1 AND otp_lockout_minutes <= 1440),
    to_door_fee NUMERIC(10, 2) NOT NULL DEFAULT 30.00 CHECK (to_door_fee >= 0),
    to_building_fee NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (to_building_fee >= 0),
    fragile_surcharge NUMERIC(10, 2) NOT NULL DEFAULT 50.00 CHECK (fragile_surcharge >= 0),
    insurance_percent NUMERIC(5, 2) NOT NULL DEFAULT 1.00 CHECK (insurance_percent >= 0 AND insurance_percent <= 50),
    max_declared_value NUMERIC(10, 2) NOT NULL DEFAULT 100000.00 CHECK (max_declared_value >= 0),
    receiver_pays_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    cod_fee NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (cod_fee >= 0),
    max_delivery_attempts INT NOT NULL DEFAULT 2 CHECK (max_delivery_attempts >= 1 AND max_delivery_attempts <= 10),
    retry_fee NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (retry_fee >= 0),
    return_to_sender_fee_percent NUMERIC(5, 2) NOT NULL DEFAULT 50.00 CHECK (return_to_sender_fee_percent >= 0 AND return_to_sender_fee_percent <= 200),
    return_to_sender_min_fee NUMERIC(10, 2) NOT NULL DEFAULT 50.00 CHECK (return_to_sender_min_fee >= 0),
    default_min_bid_below_percent NUMERIC(5, 2) NOT NULL DEFAULT 10.00 CHECK (default_min_bid_below_percent >= 0 AND default_min_bid_below_percent <= 100),
    night_surcharge_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    night_start_hour INT NOT NULL DEFAULT 22 CHECK (night_start_hour >= 0 AND night_start_hour <= 23),
    night_end_hour INT NOT NULL DEFAULT 5 CHECK (night_end_hour >= 0 AND night_end_hour <= 23),
    allowed_vehicle_codes JSONB NOT NULL DEFAULT '["bike","rikshaw","car"]'::jsonb,
    weight_tiers JSONB NOT NULL DEFAULT '[
        {"code":"small_5kg","label":"Small (Up to 5 kg)","max_kg":5,"surcharge":0,"is_active":true},
        {"code":"medium_15kg","label":"Medium (5–15 kg)","max_kg":15,"surcharge":60,"is_active":true},
        {"code":"large_20kg","label":"Large (15–20 kg)","max_kg":20,"surcharge":120,"is_active":true},
        {"code":"heavy_30kg","label":"Heavy (20–30 kg)","max_kg":30,"surcharge":220,"is_active":true}
    ]'::jsonb,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS parcel_vehicle_fares (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    vehicle_type_code VARCHAR(30) UNIQUE NOT NULL,
    base_fare NUMERIC(10, 2) NOT NULL DEFAULT 80.00 CHECK (base_fare >= 0),
    min_distance_km NUMERIC(8, 2) NOT NULL DEFAULT 3.00 CHECK (min_distance_km >= 0),
    min_fare NUMERIC(10, 2) NOT NULL DEFAULT 120.00 CHECK (min_fare >= 0),
    per_km_rate NUMERIC(10, 2) NOT NULL DEFAULT 25.00 CHECK (per_km_rate >= 0),
    per_minute_rate NUMERIC(10, 2) NOT NULL DEFAULT 2.00 CHECK (per_minute_rate >= 0),
    night_surcharge_flat NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (night_surcharge_flat >= 0),
    max_weight_kg_override NUMERIC(8, 2) CHECK (max_weight_kg_override IS NULL OR max_weight_kg_override > 0),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS parcel_zone_fares (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    zone_id UUID NOT NULL REFERENCES operational_zones(id) ON DELETE CASCADE,
    vehicle_type_code VARCHAR(30) NOT NULL,
    base_fare NUMERIC(10, 2) NOT NULL DEFAULT 80.00 CHECK (base_fare >= 0),
    min_distance_km NUMERIC(8, 2) NOT NULL DEFAULT 3.00 CHECK (min_distance_km >= 0),
    min_fare NUMERIC(10, 2) NOT NULL DEFAULT 120.00 CHECK (min_fare >= 0),
    per_km_rate NUMERIC(10, 2) NOT NULL DEFAULT 25.00 CHECK (per_km_rate >= 0),
    per_minute_rate NUMERIC(10, 2) NOT NULL DEFAULT 2.00 CHECK (per_minute_rate >= 0),
    night_surcharge_flat NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (night_surcharge_flat >= 0),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_parcel_zone_vehicle_fare UNIQUE (zone_id, vehicle_type_code)
);

ALTER TABLE parcel_booking_details
    ADD COLUMN IF NOT EXISTS weight_kg NUMERIC(8, 2),
    ADD COLUMN IF NOT EXISTS dimensions_cm VARCHAR(60),
    ADD COLUMN IF NOT EXISTS parcel_description TEXT,
    ADD COLUMN IF NOT EXISTS is_fragile BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS declared_value NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS insurance_requested BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS delivery_instructions TEXT,
    ADD COLUMN IF NOT EXISTS zone_id UUID REFERENCES operational_zones(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS zone_name VARCHAR(100),
    ADD COLUMN IF NOT EXISTS pricing_source VARCHAR(30) NOT NULL DEFAULT 'vehicle_default',
    ADD COLUMN IF NOT EXISTS recommended_fare NUMERIC(10, 2),
    ADD COLUMN IF NOT EXISTS min_allowed_fare NUMERIC(10, 2),
    ADD COLUMN IF NOT EXISTS fare_breakdown JSONB,
    ADD COLUMN IF NOT EXISTS payment_responsibility VARCHAR(20) NOT NULL DEFAULT 'sender',
    ADD COLUMN IF NOT EXISTS cod_amount NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS cod_collected BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS cod_collected_amount NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS cod_collected_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS pickup_otp_required BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS pickup_verified_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS pickup_otp_failed_attempts INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS pickup_otp_locked_until TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS delivery_otp_required BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS delivery_verified_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS delivery_otp_failed_attempts INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS delivery_otp_locked_until TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS pod_required BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS pod_uploaded_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS pod_latitude NUMERIC(10, 7),
    ADD COLUMN IF NOT EXISTS pod_longitude NUMERIC(10, 7),
    ADD COLUMN IF NOT EXISTS recipient_confirmed_name VARCHAR(100),
    ADD COLUMN IF NOT EXISTS recipient_relationship VARCHAR(50),
    ADD COLUMN IF NOT EXISTS delivery_notes TEXT,
    ADD COLUMN IF NOT EXISTS delivery_status VARCHAR(30) NOT NULL DEFAULT 'pending_pickup',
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

CREATE INDEX IF NOT EXISTS idx_parcel_booking_delivery_status
    ON parcel_booking_details(delivery_status);
