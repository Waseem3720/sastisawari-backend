-- =====================================================================
-- Database: sastisawari_ride_db
-- Service: Ride Management Service
-- Description: Central booking marketplace, inDrive-style fare bidding,
--              5 service verticals (Cab, Intercity, Rental, Parcel, Freight),
--              operational zones, surge & weather pricing, trip ratings,
--              and support dispute tickets.
-- =====================================================================

-- Required Extensions
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Safe Enum Creation
DO $$ BEGIN
    CREATE TYPE service_vertical_enum AS ENUM (
        'cab', 'city_to_city', 'rental', 'parcel', 'freight'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE ride_status_enum AS ENUM (
        'placed', 'accepted', 'arrived', 'ongoing', 'completed', 'cancelled', 'rejected', 'on_hold'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE offer_status_enum AS ENUM (
        'pending', 'accepted', 'declined', 'expired', 'withdrawn'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE cancellation_initiator_enum AS ENUM (
        'passenger', 'driver', 'admin', 'system'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE city_to_city_type_enum AS ENUM (
        'shared', 'personal', 'parcel'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE parcel_weight_tier_enum AS ENUM (
        'small_5kg', 'medium_15kg', 'large_20kg', 'heavy_30kg'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE freight_vehicle_enum AS ENUM (
        'rickshaw_xs', 'small_truck_s', 'medium_truck_m', 'large_truck_l', 'closed_truck', 'heavy_truck_l'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE ticket_status_enum AS ENUM (
        'pending', 'active', 'approved', 'rejected', 'completed'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE ticket_priority_enum AS ENUM (
        'low', 'medium', 'high', 'urgent'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- =====================================================================
-- 1. Core Bookings Table
-- =====================================================================
CREATE TABLE IF NOT EXISTS rides (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id VARCHAR(20) UNIQUE NOT NULL,         -- Human-readable Order ID e.g. 'ORD-2026-9812'
    service_type service_vertical_enum NOT NULL,
    passenger_user_id UUID NOT NULL,               -- Reference to Identity Service
    driver_user_id UUID,                           -- Assigned Captain (Identity Service)
    vehicle_type_code VARCHAR(30) NOT NULL,        -- 'car', 'bike', 'rikshaw', etc.
    pickup_address TEXT NOT NULL,
    pickup_latitude NUMERIC(10, 7) NOT NULL,
    pickup_longitude NUMERIC(10, 7) NOT NULL,
    destination_address TEXT,                      -- Nullable for open-ended rental
    destination_latitude NUMERIC(10, 7),
    destination_longitude NUMERIC(10, 7),
    estimated_distance_km NUMERIC(8, 2),
    estimated_duration_mins INT,
    actual_distance_km NUMERIC(8, 2),
    actual_duration_mins INT,
    passenger_proposed_fare NUMERIC(10, 2) NOT NULL,
    agreed_fare NUMERIC(10, 2),                    -- Final agreed fare upon bidding completion
    surge_multiplier NUMERIC(3, 2) DEFAULT 1.00,
    status ride_status_enum DEFAULT 'placed',
    ride_start_otp VARCHAR(6),                     -- Required to start trip
    auto_accept_enabled BOOLEAN DEFAULT FALSE,
    zone_id UUID,
    cancellation_reason TEXT,
    cancelled_by cancellation_initiator_enum,
    cancelled_at TIMESTAMP WITH TIME ZONE,
    started_at TIMESTAMP WITH TIME ZONE,
    completed_at TIMESTAMP WITH TIME ZONE,
    scheduled_pickup_at TIMESTAMP WITH TIME ZONE,
    idempotency_key VARCHAR(120),
    payment_method VARCHAR(30) DEFAULT 'cash',
    payment_status VARCHAR(30) DEFAULT 'pending',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_rides_status ON rides(status);
CREATE INDEX IF NOT EXISTS idx_rides_passenger ON rides(passenger_user_id);
CREATE INDEX IF NOT EXISTS idx_rides_driver ON rides(driver_user_id);
CREATE INDEX IF NOT EXISTS idx_rides_service ON rides(service_type);
CREATE INDEX IF NOT EXISTS idx_rides_created_at ON rides(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rides_scheduled_pickup ON rides(scheduled_pickup_at) WHERE scheduled_pickup_at IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_rides_passenger_idempotency ON rides(passenger_user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- =====================================================================
-- 1b. Durable Ride Completion Financial Settlement Ledger
-- =====================================================================
CREATE TABLE IF NOT EXISTS ride_settlements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ride_id UUID UNIQUE NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
    order_id VARCHAR(20),
    driver_user_id UUID NOT NULL,
    passenger_user_id UUID,
    agreed_fare NUMERIC(10, 2) DEFAULT 0.00,
    status VARCHAR(30) NOT NULL DEFAULT 'pending',
    attempt_count INT NOT NULL DEFAULT 0,
    max_auto_attempts INT NOT NULL DEFAULT 2,
    failure_reason TEXT,
    last_error TEXT,
    subscription_used BOOLEAN NOT NULL DEFAULT FALSE,
    commission_charged NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    loyalty_awarded BOOLEAN NOT NULL DEFAULT FALSE,
    loyalty_points INT NOT NULL DEFAULT 0,
    next_retry_at TIMESTAMP WITH TIME ZONE,
    last_attempted_at TIMESTAMP WITH TIME ZONE,
    settled_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_ride_settlements_status_retry
    ON ride_settlements(status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_ride_settlements_driver
    ON ride_settlements(driver_user_id);

-- =====================================================================
-- 2. Multi-Stop Waypoints Table
-- =====================================================================
CREATE TABLE IF NOT EXISTS ride_stops (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ride_id UUID NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
    stop_order INT NOT NULL,                       -- 1, 2, 3...
    address TEXT NOT NULL,
    latitude NUMERIC(10, 7) NOT NULL,
    longitude NUMERIC(10, 7) NOT NULL,
    arrived_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_ride_stop_order UNIQUE (ride_id, stop_order)
);

-- =====================================================================
-- 3. Fare Bidding & Offer Lifecycle Table
-- =====================================================================
CREATE TABLE IF NOT EXISTS ride_offers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ride_id UUID NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
    driver_user_id UUID NOT NULL,                  -- Reference to Identity Service
    offered_fare NUMERIC(10, 2) NOT NULL,
    estimated_arrival_mins INT NOT NULL,
    status offer_status_enum DEFAULT 'pending',
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,  -- 30-second decision timer window
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_ride_offers_ride ON ride_offers(ride_id);
CREATE INDEX IF NOT EXISTS idx_ride_offers_driver ON ride_offers(driver_user_id);

CREATE TABLE IF NOT EXISTS intercity_cities (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(100) NOT NULL,
    latitude NUMERIC(10, 6) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
    longitude NUMERIC(10, 6) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_intercity_cities_norm_name
    ON intercity_cities (LOWER(TRIM(REGEXP_REPLACE(name, '\s+', ' ', 'g'))));

CREATE TABLE IF NOT EXISTS intercity_corridors (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    origin_city_id UUID NOT NULL REFERENCES intercity_cities(id) ON DELETE RESTRICT,
    destination_city_id UUID NOT NULL REFERENCES intercity_cities(id) ON DELETE RESTRICT,
    vehicle_type_code VARCHAR(30),
    base_fare NUMERIC(10, 2) NOT NULL CHECK (base_fare >= 0),
    included_distance_km NUMERIC(8, 2) NOT NULL CHECK (included_distance_km >= 0),
    extra_per_km_rate NUMERIC(10, 2) NOT NULL CHECK (extra_per_km_rate >= 0),
    toll_mode VARCHAR(30) NOT NULL DEFAULT 'use_global',
    toll_amount NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (toll_amount >= 0),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_intercity_corridor_distinct CHECK (origin_city_id <> destination_city_id),
    CONSTRAINT chk_intercity_corridor_toll_mode CHECK (
        toll_mode IN ('use_global', 'included_in_fare', 'charged_separately', 'corridor_calculated')
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_intercity_active_corridor
    ON intercity_corridors (
        origin_city_id,
        destination_city_id,
        COALESCE(LOWER(TRIM(vehicle_type_code)), '')
    )
    WHERE is_active = TRUE;

CREATE TABLE IF NOT EXISTS intercity_settings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    singleton_key VARCHAR(20) UNIQUE NOT NULL DEFAULT 'default',
    fallback_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    fallback_base_fare NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (fallback_base_fare >= 0),
    fallback_per_km_rate NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (fallback_per_km_rate >= 0),
    fallback_min_fare NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (fallback_min_fare >= 0),
    fallback_min_distance_km NUMERIC(8, 2) NOT NULL DEFAULT 0.00 CHECK (fallback_min_distance_km >= 0),
    vehicle_rates JSONB NOT NULL DEFAULT '[]'::jsonb,
    personal_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    personal_multiplier NUMERIC(6, 2) NOT NULL DEFAULT 1.00 CHECK (personal_multiplier > 0),
    shared_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    shared_pricing_mode VARCHAR(40) NOT NULL DEFAULT 'split_total_by_capacity',
    shared_per_seat_rate NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (shared_per_seat_rate >= 0),
    shared_seat_percentage NUMERIC(5, 2) NOT NULL DEFAULT 30.00 CHECK (shared_seat_percentage > 0 AND shared_seat_percentage <= 100),
    shared_min_seats_per_booking INT NOT NULL DEFAULT 1 CHECK (shared_min_seats_per_booking >= 1),
    shared_max_seats_per_booking INT NOT NULL DEFAULT 4 CHECK (shared_max_seats_per_booking >= shared_min_seats_per_booking),
    shared_use_vehicle_seating_capacity BOOLEAN NOT NULL DEFAULT TRUE,
    motorway_toll_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    default_toll_mode VARCHAR(30) NOT NULL DEFAULT 'included_in_fare',
    separate_toll_amount NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (separate_toll_amount >= 0),
    corridor_default_toll_amount NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (corridor_default_toll_amount >= 0),
    toll_disclosure_note TEXT DEFAULT 'Motorway & toll handling is shown separately in the fare breakdown.',
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS intercity_shared_pools (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    origin_city_id UUID NOT NULL REFERENCES intercity_cities(id) ON DELETE RESTRICT,
    destination_city_id UUID NOT NULL REFERENCES intercity_cities(id) ON DELETE RESTRICT,
    travel_date DATE NOT NULL,
    departure_time_window VARCHAR(50) NOT NULL,
    vehicle_type_code VARCHAR(30) NOT NULL,
    total_seats INT NOT NULL CHECK (total_seats >= 1),
    reserved_seats INT NOT NULL DEFAULT 0 CHECK (reserved_seats >= 0 AND reserved_seats <= total_seats),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_intercity_shared_pool UNIQUE (
        origin_city_id,
        destination_city_id,
        travel_date,
        departure_time_window,
        vehicle_type_code
    )
);

-- =====================================================================
-- 4. City to City (Intercity) Specific Details
-- =====================================================================
CREATE TABLE IF NOT EXISTS city_to_city_details (
    ride_id UUID PRIMARY KEY REFERENCES rides(id) ON DELETE CASCADE,
    ride_type city_to_city_type_enum NOT NULL,    -- Shared vs Personal
    travel_date DATE NOT NULL,
    departure_time_window VARCHAR(50) NOT NULL,    -- e.g. '08:00 AM - 10:00 AM'
    vehicle_class VARCHAR(30) NOT NULL,           -- Economy, Comfort Sedan, Executive, Family SUV
    seats_requested INT NOT NULL DEFAULT 1,
    seats_total_available INT,
    price_per_seat NUMERIC(10, 2),
    luggage_bags_count INT DEFAULT 0,
    full_ac_requested BOOLEAN DEFAULT TRUE,
    toll_tax_included BOOLEAN DEFAULT TRUE,
    motorway_only BOOLEAN DEFAULT TRUE,
    notes_for_driver TEXT,
    origin_city_id UUID REFERENCES intercity_cities(id) ON DELETE SET NULL,
    destination_city_id UUID REFERENCES intercity_cities(id) ON DELETE SET NULL,
    corridor_id UUID REFERENCES intercity_corridors(id) ON DELETE SET NULL,
    shared_pool_id UUID REFERENCES intercity_shared_pools(id) ON DELETE SET NULL,
    pricing_source VARCHAR(30),
    estimated_fare_total NUMERIC(10, 2),
    toll_mode VARCHAR(30),
    toll_amount NUMERIC(10, 2) DEFAULT 0.00,
    toll_included_in_fare BOOLEAN DEFAULT TRUE,
    fare_breakdown JSONB,
    seats_reserved INT NOT NULL DEFAULT 0,
    seats_remaining INT,
    seat_reservation_status VARCHAR(30) DEFAULT 'none'
);

-- =====================================================================
-- 5. Rental Booking Specific Details, Packages & Settings
-- =====================================================================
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

CREATE TABLE IF NOT EXISTS rental_packages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title VARCHAR(100) NOT NULL,                  -- '4 Hours / 40 KM'
    description TEXT,
    vehicle_type_code VARCHAR(30) NOT NULL,
    base_fare NUMERIC(10, 2) NOT NULL,
    included_hours INT NOT NULL,
    included_distance_km INT NOT NULL,
    extra_km_fare NUMERIC(10, 2) NOT NULL,
    extra_hour_fare NUMERIC(10, 2) NOT NULL,
    with_driver_available BOOLEAN NOT NULL DEFAULT TRUE,
    self_drive_available BOOLEAN NOT NULL DEFAULT FALSE,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_rental_packages_vehicle_active
    ON rental_packages (LOWER(TRIM(vehicle_type_code)), is_active);

CREATE TABLE IF NOT EXISTS rental_booking_details (
    ride_id UUID PRIMARY KEY REFERENCES rides(id) ON DELETE CASCADE,
    package_id UUID NOT NULL REFERENCES rental_packages(id) ON DELETE RESTRICT,
    package_title VARCHAR(100),
    with_driver BOOLEAN DEFAULT TRUE,
    booked_hours INT NOT NULL,
    base_fare NUMERIC(10, 2),
    included_hours INT,
    included_distance_km INT,
    extra_km_fare NUMERIC(10, 2),
    extra_hour_fare NUMERIC(10, 2),
    recommended_fare NUMERIC(10, 2),
    min_allowed_fare NUMERIC(10, 2),
    fare_breakdown JSONB,
    elapsed_hours NUMERIC(6, 2) DEFAULT 0.00,
    elapsed_distance_km NUMERIC(8, 2) DEFAULT 0.00,
    overtime_hours NUMERIC(6, 2) DEFAULT 0.00,
    extra_distance_km NUMERIC(8, 2) DEFAULT 0.00,
    overtime_surcharge NUMERIC(10, 2) DEFAULT 0.00,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS operational_zones (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(100) UNIQUE NOT NULL,            -- 'Lahore Metro', 'Karachi South', 'Islamabad Capital'
    city VARCHAR(50) NOT NULL,
    polygon_coordinates JSONB NOT NULL,           -- GeoJSON boundary polygon
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- =====================================================================
-- 6. Courier (Parcel) Specific Details, Pricing & Settings
-- =====================================================================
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

CREATE TABLE IF NOT EXISTS parcel_booking_details (
    ride_id UUID PRIMARY KEY REFERENCES rides(id) ON DELETE CASCADE,
    sender_name VARCHAR(100) NOT NULL,
    sender_phone_masked VARCHAR(20) NOT NULL,
    receiver_name VARCHAR(100) NOT NULL,
    receiver_phone_masked VARCHAR(20) NOT NULL,
    delivery_mode VARCHAR(20) NOT NULL,           -- 'to_door', 'to_building'
    weight_tier parcel_weight_tier_enum NOT NULL,
    item_category VARCHAR(100) NOT NULL,          -- Food, Documents, Electronics, Clothes, Pharmacy
    confirmation_pin VARCHAR(4) NOT NULL,         -- Mandatory 4-digit delivery handover PIN
    receiver_pays BOOLEAN DEFAULT FALSE,
    proof_of_delivery_photo VARCHAR(500),
    weight_kg NUMERIC(8, 2),
    dimensions_cm VARCHAR(60),
    parcel_description TEXT,
    is_fragile BOOLEAN NOT NULL DEFAULT FALSE,
    declared_value NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    insurance_requested BOOLEAN NOT NULL DEFAULT FALSE,
    delivery_instructions TEXT,
    zone_id UUID REFERENCES operational_zones(id) ON DELETE SET NULL,
    zone_name VARCHAR(100),
    pricing_source VARCHAR(30) NOT NULL DEFAULT 'vehicle_default',
    recommended_fare NUMERIC(10, 2),
    min_allowed_fare NUMERIC(10, 2),
    fare_breakdown JSONB,
    payment_responsibility VARCHAR(20) NOT NULL DEFAULT 'sender',
    cod_amount NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    cod_collected BOOLEAN NOT NULL DEFAULT FALSE,
    cod_collected_amount NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    cod_collected_at TIMESTAMP WITH TIME ZONE,
    pickup_otp_required BOOLEAN NOT NULL DEFAULT FALSE,
    pickup_verified_at TIMESTAMP WITH TIME ZONE,
    pickup_otp_failed_attempts INT NOT NULL DEFAULT 0,
    pickup_otp_locked_until TIMESTAMP WITH TIME ZONE,
    delivery_otp_required BOOLEAN NOT NULL DEFAULT TRUE,
    delivery_verified_at TIMESTAMP WITH TIME ZONE,
    delivery_otp_failed_attempts INT NOT NULL DEFAULT 0,
    delivery_otp_locked_until TIMESTAMP WITH TIME ZONE,
    pod_required BOOLEAN NOT NULL DEFAULT FALSE,
    pod_uploaded_at TIMESTAMP WITH TIME ZONE,
    pod_latitude NUMERIC(10, 7),
    pod_longitude NUMERIC(10, 7),
    recipient_confirmed_name VARCHAR(100),
    recipient_relationship VARCHAR(50),
    delivery_notes TEXT,
    delivery_status VARCHAR(30) NOT NULL DEFAULT 'pending_pickup',
    delivery_attempt_count INT NOT NULL DEFAULT 0,
    max_delivery_attempts INT NOT NULL DEFAULT 2,
    failed_reason TEXT,
    failed_at TIMESTAMP WITH TIME ZONE,
    next_retry_at TIMESTAMP WITH TIME ZONE,
    return_initiated_at TIMESTAMP WITH TIME ZONE,
    return_completed_at TIMESTAMP WITH TIME ZONE,
    return_fare NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    return_otp VARCHAR(4),
    return_otp_failed_attempts INT NOT NULL DEFAULT 0,
    return_otp_locked_until TIMESTAMP WITH TIME ZONE,
    return_confirmed_to VARCHAR(100),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_parcel_booking_delivery_status
    ON parcel_booking_details(delivery_status);

-- =====================================================================
-- 7. Freight Logistics Specific Details
-- =====================================================================
CREATE TABLE IF NOT EXISTS freight_settings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    singleton_key VARCHAR(20) UNIQUE NOT NULL DEFAULT 'default',
    service_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    bidding_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    fixed_price_auto_accept BOOLEAN NOT NULL DEFAULT FALSE,
    search_timer_seconds INT NOT NULL DEFAULT 120,
    advance_booking_min_minutes INT NOT NULL DEFAULT 0,
    pickup_otp_required BOOLEAN NOT NULL DEFAULT FALSE,
    pickup_photo_required BOOLEAN NOT NULL DEFAULT FALSE,
    delivery_otp_required BOOLEAN NOT NULL DEFAULT TRUE,
    pod_photo_required BOOLEAN NOT NULL DEFAULT FALSE,
    otp_max_attempts INT NOT NULL DEFAULT 5,
    otp_lockout_minutes INT NOT NULL DEFAULT 15,
    max_loaders INT NOT NULL DEFAULT 4,
    loader_rate_per_person NUMERIC(10, 2) NOT NULL DEFAULT 500.00,
    closed_body_surcharge NUMERIC(10, 2) NOT NULL DEFAULT 400.00,
    passenger_assist_fee NUMERIC(10, 2) NOT NULL DEFAULT 300.00,
    extra_stop_fee NUMERIC(10, 2) NOT NULL DEFAULT 250.00,
    waiting_free_minutes INT NOT NULL DEFAULT 15,
    waiting_charge_per_min NUMERIC(10, 2) NOT NULL DEFAULT 15.00,
    fragile_surcharge NUMERIC(10, 2) NOT NULL DEFAULT 200.00,
    insurance_percent NUMERIC(5, 2) NOT NULL DEFAULT 1.00,
    max_declared_value NUMERIC(12, 2) NOT NULL DEFAULT 500000.00,
    max_weight_kg NUMERIC(10, 2) NOT NULL DEFAULT 10000.00,
    receiver_pays_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    cod_fee NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    max_delivery_attempts INT NOT NULL DEFAULT 2,
    retry_fee NUMERIC(10, 2) NOT NULL DEFAULT 300.00,
    return_to_origin_fee_percent NUMERIC(5, 2) NOT NULL DEFAULT 50.00,
    return_to_origin_min_fee NUMERIC(10, 2) NOT NULL DEFAULT 300.00,
    default_min_bid_below_percent NUMERIC(5, 2) NOT NULL DEFAULT 10.00,
    night_surcharge_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    night_start_hour INT NOT NULL DEFAULT 22,
    night_end_hour INT NOT NULL DEFAULT 5,
    allowed_vehicle_codes JSONB NOT NULL DEFAULT '["rickshaw_xs","small_truck_s","medium_truck_m","large_truck_l","closed_truck"]'::jsonb,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS freight_vehicle_fares (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    vehicle_type_code VARCHAR(30) UNIQUE NOT NULL,
    base_fare NUMERIC(10, 2) NOT NULL DEFAULT 1200.00,
    min_distance_km NUMERIC(8, 2) NOT NULL DEFAULT 5.00,
    min_fare NUMERIC(10, 2) NOT NULL DEFAULT 1500.00,
    per_km_rate NUMERIC(10, 2) NOT NULL DEFAULT 80.00,
    per_minute_rate NUMERIC(10, 2) NOT NULL DEFAULT 5.00,
    loader_rate_per_person NUMERIC(10, 2) NOT NULL DEFAULT 500.00,
    closed_body_surcharge NUMERIC(10, 2) NOT NULL DEFAULT 400.00,
    night_surcharge_flat NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    max_weight_kg_override NUMERIC(10, 2),
    max_volume_cbm NUMERIC(8, 2),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS freight_zone_fares (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    zone_id UUID NOT NULL REFERENCES operational_zones(id) ON DELETE CASCADE,
    vehicle_type_code VARCHAR(30) NOT NULL,
    base_fare NUMERIC(10, 2) NOT NULL DEFAULT 1200.00,
    min_distance_km NUMERIC(8, 2) NOT NULL DEFAULT 5.00,
    min_fare NUMERIC(10, 2) NOT NULL DEFAULT 1500.00,
    per_km_rate NUMERIC(10, 2) NOT NULL DEFAULT 80.00,
    per_minute_rate NUMERIC(10, 2) NOT NULL DEFAULT 5.00,
    loader_rate_per_person NUMERIC(10, 2) NOT NULL DEFAULT 500.00,
    closed_body_surcharge NUMERIC(10, 2) NOT NULL DEFAULT 400.00,
    night_surcharge_flat NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_freight_zone_vehicle_fare UNIQUE (zone_id, vehicle_type_code)
);

CREATE TABLE IF NOT EXISTS freight_booking_details (
    ride_id UUID PRIMARY KEY REFERENCES rides(id) ON DELETE CASCADE,
    vehicle_category freight_vehicle_enum NOT NULL,
    vehicle_base_charge NUMERIC(10, 2) NOT NULL,
    loaders_count INT DEFAULT 0,                  -- 0..N loaders
    loaders_charge NUMERIC(10, 2) DEFAULT 0.00,
    cargo_description TEXT NOT NULL,
    cargo_photo_url VARCHAR(500),
    pickup_urgency VARCHAR(30) NOT NULL,          -- 'within_20_mins', 'within_1_hour', 'scheduled'
    closed_body_required BOOLEAN DEFAULT FALSE,
    passenger_assist_ride BOOLEAN DEFAULT FALSE,  -- +1 passenger ride along
    cargo_type VARCHAR(80),
    weight_kg NUMERIC(10, 2),
    dimensions_cm VARCHAR(60),
    packages_count INT NOT NULL DEFAULT 1,
    is_fragile BOOLEAN NOT NULL DEFAULT FALSE,
    declared_value NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
    insurance_requested BOOLEAN NOT NULL DEFAULT FALSE,
    special_instructions TEXT,
    sender_name VARCHAR(100),
    sender_phone_masked VARCHAR(25),
    receiver_name VARCHAR(100),
    receiver_phone_masked VARCHAR(25),
    receiver_pays BOOLEAN NOT NULL DEFAULT FALSE,
    payment_responsibility VARCHAR(20) NOT NULL DEFAULT 'sender',
    cod_amount NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    cod_collected BOOLEAN NOT NULL DEFAULT FALSE,
    cod_collected_amount NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    cod_collected_at TIMESTAMP WITH TIME ZONE,
    zone_id UUID REFERENCES operational_zones(id) ON DELETE SET NULL,
    zone_name VARCHAR(100),
    pricing_source VARCHAR(30) NOT NULL DEFAULT 'vehicle_default',
    recommended_fare NUMERIC(10, 2),
    min_allowed_fare NUMERIC(10, 2),
    extra_stops_charge NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    closed_body_surcharge NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    passenger_assist_charge NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    waiting_charge_per_min NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    actual_waiting_mins INT NOT NULL DEFAULT 0,
    waiting_surcharge NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    fare_breakdown JSONB,
    pickup_otp_required BOOLEAN NOT NULL DEFAULT FALSE,
    pickup_verified_at TIMESTAMP WITH TIME ZONE,
    pickup_otp_failed_attempts INT NOT NULL DEFAULT 0,
    pickup_otp_locked_until TIMESTAMP WITH TIME ZONE,
    pickup_photo_required BOOLEAN NOT NULL DEFAULT FALSE,
    pickup_photo_url VARCHAR(500),
    delivery_otp_required BOOLEAN NOT NULL DEFAULT TRUE,
    confirmation_pin VARCHAR(4),
    delivery_verified_at TIMESTAMP WITH TIME ZONE,
    delivery_otp_failed_attempts INT NOT NULL DEFAULT 0,
    delivery_otp_locked_until TIMESTAMP WITH TIME ZONE,
    pod_photo_required BOOLEAN NOT NULL DEFAULT FALSE,
    pod_photo_url VARCHAR(500),
    pod_uploaded_at TIMESTAMP WITH TIME ZONE,
    pod_latitude NUMERIC(10, 7),
    pod_longitude NUMERIC(10, 7),
    recipient_confirmed_name VARCHAR(100),
    recipient_relationship VARCHAR(50),
    delivery_notes TEXT,
    freight_status VARCHAR(35) NOT NULL DEFAULT 'pending_pickup',
    delivery_attempt_count INT NOT NULL DEFAULT 0,
    max_delivery_attempts INT NOT NULL DEFAULT 2,
    failed_reason TEXT,
    failed_at TIMESTAMP WITH TIME ZONE,
    next_retry_at TIMESTAMP WITH TIME ZONE,
    return_initiated_at TIMESTAMP WITH TIME ZONE,
    return_completed_at TIMESTAMP WITH TIME ZONE,
    return_fare NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    return_otp VARCHAR(4),
    return_otp_failed_attempts INT NOT NULL DEFAULT 0,
    return_otp_locked_until TIMESTAMP WITH TIME ZONE,
    return_confirmed_to VARCHAR(100),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- =====================================================================
-- 8. Operational Business Zones & Geofencing (Zone Table Defined Above)
-- =====================================================================
CREATE TABLE IF NOT EXISTS zone_fare_configs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    zone_id UUID NOT NULL REFERENCES operational_zones(id) ON DELETE CASCADE,
    vehicle_type_code VARCHAR(30) NOT NULL,
    base_fare NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    min_distance_km NUMERIC(6, 2) NOT NULL,
    min_fare NUMERIC(10, 2) NOT NULL,
    per_km_rate NUMERIC(10, 2) NOT NULL,
    waiting_charge_per_min NUMERIC(10, 2) DEFAULT 0.00,
    in_transit_per_min_charge NUMERIC(10, 2) DEFAULT 0.00,
    night_surcharge_flat NUMERIC(10, 2) DEFAULT 0.00,
    CONSTRAINT uq_zone_vehicle_fare UNIQUE (zone_id, vehicle_type_code)
);

CREATE TABLE IF NOT EXISTS cab_vehicle_fares (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    vehicle_type_code VARCHAR(30) UNIQUE NOT NULL,
    base_fare NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (base_fare >= 0),
    min_distance_km NUMERIC(8, 2) NOT NULL DEFAULT 2.00 CHECK (min_distance_km >= 0),
    min_fare NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (min_fare >= 0),
    per_km_rate NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (per_km_rate >= 0),
    per_minute_rate NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (per_minute_rate >= 0),
    waiting_charge_per_min NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (waiting_charge_per_min >= 0),
    night_surcharge_flat NUMERIC(10, 2) NOT NULL DEFAULT 0.00 CHECK (night_surcharge_flat >= 0),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS cab_booking_details (
    ride_id UUID PRIMARY KEY REFERENCES rides(id) ON DELETE CASCADE,
    zone_id UUID REFERENCES operational_zones(id) ON DELETE SET NULL,
    zone_name VARCHAR(100),
    pricing_source VARCHAR(30) NOT NULL DEFAULT 'vehicle_default',
    recommended_fare NUMERIC(10, 2),
    min_allowed_fare NUMERIC(10, 2),
    surge_multiplier NUMERIC(4, 2) NOT NULL DEFAULT 1.00,
    night_surcharge_applied NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    fare_breakdown JSONB,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- =====================================================================
-- 9. Surge & Weather Pricing Engine Rules
-- =====================================================================
CREATE TABLE IF NOT EXISTS surge_pricing_rules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    is_enabled BOOLEAN DEFAULT TRUE,
    min_rides_threshold INT DEFAULT 2,
    demand_driver_ratio NUMERIC(4, 2) DEFAULT 1.10,
    min_multiplier NUMERIC(3, 2) DEFAULT 1.10,
    max_multiplier NUMERIC(3, 2) DEFAULT 2.50,
    driver_bonus_share_percent NUMERIC(5, 2) DEFAULT 100.00,
    cooldown_seconds INT DEFAULT 100,
    weather_surge_enabled BOOLEAN DEFAULT TRUE,
    weather_rain_enabled BOOLEAN DEFAULT TRUE,
    weather_fog_enabled BOOLEAN DEFAULT TRUE,
    weather_storm_enabled BOOLEAN DEFAULT TRUE,
    weather_surcharge_percent NUMERIC(5, 2) DEFAULT 20.00,
    weather_max_cap_percent NUMERIC(5, 2) DEFAULT 50.00,
    night_surcharge_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    night_start_hour INT NOT NULL DEFAULT 22,
    night_end_hour INT NOT NULL DEFAULT 5,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- =====================================================================
-- 10. Trip Ratings & Post-Ride Feedback
-- =====================================================================
CREATE TABLE IF NOT EXISTS trip_ratings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ride_id UUID NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
    rater_user_id UUID NOT NULL,
    rated_user_id UUID NOT NULL,
    score INT CHECK (score BETWEEN 1 AND 5),
    quick_tags TEXT[],                            -- e.g. {'safe_driving', 'clean_car', 'polite'}
    comments TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_trip_rating_ride_rater UNIQUE (ride_id, rater_user_id)
);

-- =====================================================================
-- 11. Support Desk & Dispute Tickets
-- =====================================================================
CREATE TABLE IF NOT EXISTS support_tickets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ticket_number VARCHAR(20) UNIQUE NOT NULL,    -- 'TCK-10492'
    user_id UUID NOT NULL,
    ride_id UUID REFERENCES rides(id) ON DELETE SET NULL,
    category VARCHAR(50) NOT NULL,                -- 'Trips and Fares', 'Payments', 'Safety', 'Parcels'
    subject VARCHAR(200) NOT NULL,
    status ticket_status_enum DEFAULT 'pending',
    priority ticket_priority_enum DEFAULT 'medium',
    assigned_agent_id UUID,                        -- Operations agent in Identity Service
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS support_ticket_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ticket_id UUID NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
    sender_user_id UUID NOT NULL,
    sender_type VARCHAR(20) NOT NULL,             -- 'user', 'agent'
    message_text TEXT NOT NULL,
    attachment_url VARCHAR(500),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);


-- =====================================================================
-- 12. Admin Dashboard Generic Resources & Ride Timing Settings
-- =====================================================================
CREATE TABLE IF NOT EXISTS dashboard_resources (
    id UUID PRIMARY KEY,
    resource_type VARCHAR(80) NOT NULL,
    data JSONB NOT NULL,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_dashboard_resources_type ON dashboard_resources(resource_type);
CREATE INDEX IF NOT EXISTS idx_dashboard_resources_service_key
    ON dashboard_resources (LOWER(COALESCE(data->>'service_key', data->>'id', '')))
    WHERE resource_type = 'services';

CREATE TABLE IF NOT EXISTS ride_settings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    offer_timeout_seconds INT NOT NULL,
    search_timer_seconds INT NOT NULL,
    driver_search_radius_km NUMERIC(8, 2) DEFAULT 0.00,
    min_accept_amount NUMERIC(10, 2) DEFAULT 0.00,
    min_bid_below_zone_percent NUMERIC(5, 2) DEFAULT 0.00,
    require_document_verification BOOLEAN DEFAULT TRUE,
    auto_approve_drivers BOOLEAN DEFAULT FALSE,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);
