-- Cab / City Ride: Operational vehicle fares, zone overrides, surge/night columns, and ride payment fields
-- Safe & idempotent migration for Ride DB.

ALTER TABLE rides
    ADD COLUMN IF NOT EXISTS payment_method VARCHAR(30) DEFAULT 'cash',
    ADD COLUMN IF NOT EXISTS payment_status VARCHAR(30) DEFAULT 'pending';

CREATE TABLE IF NOT EXISTS operational_zones (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(100) UNIQUE NOT NULL,
    city VARCHAR(50) NOT NULL,
    polygon_coordinates JSONB NOT NULL,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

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

ALTER TABLE zone_fare_configs
    ADD COLUMN IF NOT EXISTS base_fare NUMERIC(10, 2) NOT NULL DEFAULT 0.00;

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

ALTER TABLE surge_pricing_rules
    ADD COLUMN IF NOT EXISTS night_surcharge_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS night_start_hour INT NOT NULL DEFAULT 22,
    ADD COLUMN IF NOT EXISTS night_end_hour INT NOT NULL DEFAULT 5;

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
