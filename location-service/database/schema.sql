-- =====================================================================
-- Database: sastisawari_location_comm_db
-- Service: Location & Communication Service
-- Description: Real-time geospatial telematics (PostGIS), proximity search,
--              chat rooms, push/SMS notifications, SOS emergency,
--              call privacy masking, and promotional content.
-- =====================================================================

-- Required Extensions
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Safe Enum Creation
DO $$ BEGIN
    CREATE TYPE sos_type_enum AS ENUM (
        'medical', 'crime_harassment', 'accident', 'vehicle_breakdown'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE sos_status_enum AS ENUM (
        'pending', 'in_progress', 'resolved', 'cancelled'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE notif_channel_enum AS ENUM (
        'push', 'whatsapp', 'sms', 'email'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE notif_audience_enum AS ENUM (
        'customer', 'driver', 'all'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE chat_room_type_enum AS ENUM (
        'ride_chat', 'support_chat'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- =====================================================================
-- 1. Real-Time Driver Locations Table (High-frequency UPSERTs)
-- =====================================================================
CREATE TABLE IF NOT EXISTS driver_locations (
    driver_user_id UUID PRIMARY KEY,               -- Reference to Identity Service
    vehicle_type_code VARCHAR(30) NOT NULL,        -- 'car', 'bike', 'rikshaw', 'small_truck', etc.
    latitude NUMERIC(10, 7) NOT NULL,
    longitude NUMERIC(10, 7) NOT NULL,
    geom GEOMETRY(Point, 4326) NOT NULL,           -- PostGIS geometry point (WGS84)
    heading_degrees NUMERIC(5, 2) DEFAULT 0.00,    -- Compass orientation (0 - 360)
    speed_kmh NUMERIC(5, 2) DEFAULT 0.00,
    is_online BOOLEAN DEFAULT FALSE,
    current_ride_id UUID,                          -- Null if free; active Ride ID if busy
    last_ping_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_driver_locations_geom ON driver_locations USING GIST (geom);
CREATE INDEX IF NOT EXISTS idx_driver_locations_online ON driver_locations (is_online, vehicle_type_code) WHERE is_online = TRUE;

-- =====================================================================
-- 2. Historical GPS Breadcrumbs Table (Audit Trail & Route Reconstruction)
-- =====================================================================
CREATE TABLE IF NOT EXISTS trip_gps_breadcrumbs (
    id BIGSERIAL PRIMARY KEY,
    ride_id UUID NOT NULL,                         -- Reference to Ride Management Service
    driver_user_id UUID NOT NULL,
    latitude NUMERIC(10, 7) NOT NULL,
    longitude NUMERIC(10, 7) NOT NULL,
    speed_kmh NUMERIC(5, 2),
    recorded_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_trip_breadcrumbs_ride ON trip_gps_breadcrumbs(ride_id, recorded_at);

-- =====================================================================
-- 3. Emergency SOS Incident Records Table
-- =====================================================================
CREATE TABLE IF NOT EXISTS sos_alerts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id UUID NOT NULL,                      -- Reference to Ride Management Service
    caller_user_id UUID NOT NULL,                  -- Reference to Identity Service User
    caller_role VARCHAR(20) NOT NULL,              -- 'passenger', 'driver'
    sos_type sos_type_enum NOT NULL,
    latitude NUMERIC(10, 7) NOT NULL,
    longitude NUMERIC(10, 7) NOT NULL,
    geom GEOMETRY(Point, 4326) NOT NULL,
    google_maps_url TEXT NOT NULL,                 -- Pre-computed direct Maps link
    status sos_status_enum DEFAULT 'pending',
    police_notified BOOLEAN DEFAULT FALSE,
    resolution_notes TEXT,
    handled_by_admin_id UUID,                      -- Identity Service Admin
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    resolved_at TIMESTAMP WITH TIME ZONE
);

CREATE INDEX IF NOT EXISTS idx_sos_alerts_status ON sos_alerts(status);
CREATE INDEX IF NOT EXISTS idx_sos_alerts_geom ON sos_alerts USING GIST (geom);
CREATE INDEX IF NOT EXISTS idx_sos_alerts_created_at ON sos_alerts(created_at DESC);

-- =====================================================================
-- 4. In-App Chat Rooms & Messages Tables
-- =====================================================================
CREATE TABLE IF NOT EXISTS chat_rooms (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    room_type chat_room_type_enum NOT NULL,
    reference_id UUID NOT NULL,                    -- Ride ID or Support Ticket ID
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    closed_at TIMESTAMP WITH TIME ZONE,
    CONSTRAINT uq_chat_reference UNIQUE (room_type, reference_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_rooms_ref ON chat_rooms(reference_id);

CREATE TABLE IF NOT EXISTS chat_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    room_id UUID NOT NULL REFERENCES chat_rooms(id) ON DELETE CASCADE,
    sender_user_id UUID NOT NULL,
    sender_name VARCHAR(100) NOT NULL,
    message_text TEXT NOT NULL,
    attachment_url VARCHAR(500),                   -- Photos or voice note recordings
    is_read BOOLEAN DEFAULT FALSE,
    sent_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_room ON chat_messages(room_id, sent_at ASC);

-- =====================================================================
-- 5. Omni-Channel Notification Dispatch Logs
-- =====================================================================
CREATE TABLE IF NOT EXISTS notification_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    recipient_user_id UUID NOT NULL,
    channel notif_channel_enum NOT NULL,
    title VARCHAR(200),
    body TEXT NOT NULL,
    delivery_status VARCHAR(20) DEFAULT 'delivered', -- 'queued', 'sent', 'delivered', 'failed'
    provider_response_id VARCHAR(100),
    metadata JSONB,
    sent_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_notif_logs_recipient ON notification_logs(recipient_user_id);
CREATE INDEX IF NOT EXISTS idx_notif_logs_created ON notification_logs(sent_at DESC);

-- =====================================================================
-- 6. Marketing Push Campaigns
-- =====================================================================
CREATE TABLE IF NOT EXISTS push_campaigns (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title VARCHAR(150) NOT NULL,
    description TEXT NOT NULL,
    target_audience notif_audience_enum NOT NULL,  -- Customer, Driver, All
    image_url VARCHAR(500),
    sent_by_admin_id UUID NOT NULL,
    recipient_count INT DEFAULT 0,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- =====================================================================
-- 7. Transactional Email Templates Catalog
-- =====================================================================
CREATE TABLE IF NOT EXISTS email_templates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    template_key VARCHAR(50) UNIQUE NOT NULL,      -- 'ride_receipt', 'welcome_driver', 'payout_processed'
    subject VARCHAR(200) NOT NULL,
    body_html TEXT NOT NULL,
    placeholders VARCHAR(100)[],                  -- {'user_name', 'order_id', 'amount', 'date'}
    is_active BOOLEAN DEFAULT TRUE,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- =====================================================================
-- 8. Privacy Phone Number Masking Registry
-- =====================================================================
CREATE TABLE IF NOT EXISTS masked_call_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ride_id UUID UNIQUE NOT NULL,
    virtual_proxy_number VARCHAR(20) NOT NULL,    -- Virtual DID e.g. +9251000111
    passenger_phone VARCHAR(15) NOT NULL,
    driver_phone VARCHAR(15) NOT NULL,
    provider_session_id VARCHAR(120),
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL, -- Closes after trip completion
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- =====================================================================
-- 9. Mobile App Onboarding Screens & Promotional Banners CMS
-- =====================================================================
CREATE TABLE IF NOT EXISTS onboarding_screens (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    target_audience notif_audience_enum NOT NULL,  -- Customer or Driver
    title VARCHAR(100) NOT NULL,
    description TEXT NOT NULL,
    image_url VARCHAR(500) NOT NULL DEFAULT '',
    display_order INT NOT NULL DEFAULT 1,
    is_active BOOLEAN DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS promotional_banners (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title VARCHAR(100) NOT NULL,
    description TEXT,
    offer_text VARCHAR(200),
    offer_banner BOOLEAN DEFAULT TRUE,
    banner_image_url TEXT NOT NULL DEFAULT '',
    target_audience notif_audience_enum DEFAULT 'all',
    deep_link_path VARCHAR(200),                  -- e.g. '/subscriptions/plans'
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- =====================================================================
-- 10. Admin Dashboard Generic Resources (Banners, Onboarding, Templates)
-- =====================================================================
CREATE TABLE IF NOT EXISTS dashboard_resources (
    id UUID PRIMARY KEY,
    resource_type VARCHAR(80) NOT NULL,
    data JSONB NOT NULL,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_dashboard_resources_type ON dashboard_resources(resource_type);

-- =====================================================================
-- 11. Masked Calling / Telephony Settings & SOS Alert Settings
-- =====================================================================
CREATE TABLE IF NOT EXISTS telephony_settings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    virtual_proxy_phone VARCHAR(30) NOT NULL,
    provider VARCHAR(30) DEFAULT 'proxy_did',
    provider_account_sid VARCHAR(120),
    provider_auth_token TEXT,
    provider_service_sid VARCHAR(120),
    provider_webhook_url VARCHAR(500),
    is_active BOOLEAN DEFAULT TRUE,
    last_tested_at TIMESTAMPTZ,
    last_test_status VARCHAR(30),
    last_test_error TEXT,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sos_settings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    channel VARCHAR(30) DEFAULT 'auto',           -- 'auto', 'whatsapp', 'webhook', 'twilio_sms'
    emergency_number VARCHAR(30),
    webhook_url VARCHAR(500),
    webhook_secret TEXT,
    twilio_from_number VARCHAR(30),
    is_active BOOLEAN DEFAULT TRUE,
    last_tested_at TIMESTAMPTZ,
    last_test_status VARCHAR(30),
    last_test_error TEXT,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

-- =====================================================================
-- 12. Firebase Cloud Messaging (FCM) Settings & Registered Device Tokens
-- =====================================================================
CREATE TABLE IF NOT EXISTS fcm_settings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sender_key TEXT,
    web_key TEXT,
    json_file_name VARCHAR(255),
    service_account_json JSONB NOT NULL,
    is_active BOOLEAN DEFAULT TRUE,
    last_tested_at TIMESTAMPTZ,
    last_test_status VARCHAR(30),
    last_test_error TEXT,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS device_tokens (
    user_id UUID PRIMARY KEY,
    role VARCHAR(20) NOT NULL,
    fcm_token TEXT NOT NULL,
    platform VARCHAR(20),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_device_tokens_role ON device_tokens(role);
