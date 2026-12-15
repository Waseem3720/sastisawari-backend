-- Stage 2: Intercity / City-to-City configuration, corridor pricing, seat inventory, and scheduled pickups
-- Safe & idempotent for staging/production execution.

ALTER TABLE rides
    ADD COLUMN IF NOT EXISTS scheduled_pickup_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(120);

CREATE INDEX IF NOT EXISTS idx_rides_scheduled_pickup
    ON rides(scheduled_pickup_at)
    WHERE scheduled_pickup_at IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_rides_passenger_idempotency
    ON rides(passenger_user_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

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
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_intercity_shared_pricing_mode CHECK (
        shared_pricing_mode IN ('split_total_by_capacity', 'fixed_per_seat', 'percentage_of_personal')
    ),
    CONSTRAINT chk_intercity_default_toll_mode CHECK (
        default_toll_mode IN ('included_in_fare', 'charged_separately', 'corridor_calculated')
    )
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

ALTER TABLE city_to_city_details
    ADD COLUMN IF NOT EXISTS origin_city_id UUID REFERENCES intercity_cities(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS destination_city_id UUID REFERENCES intercity_cities(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS corridor_id UUID REFERENCES intercity_corridors(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS shared_pool_id UUID REFERENCES intercity_shared_pools(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS pricing_source VARCHAR(30),
    ADD COLUMN IF NOT EXISTS estimated_fare_total NUMERIC(10, 2),
    ADD COLUMN IF NOT EXISTS toll_mode VARCHAR(30),
    ADD COLUMN IF NOT EXISTS toll_amount NUMERIC(10, 2) DEFAULT 0.00,
    ADD COLUMN IF NOT EXISTS toll_included_in_fare BOOLEAN DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS fare_breakdown JSONB,
    ADD COLUMN IF NOT EXISTS seats_reserved INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS seats_remaining INT,
    ADD COLUMN IF NOT EXISTS seat_reservation_status VARCHAR(30) DEFAULT 'none';
