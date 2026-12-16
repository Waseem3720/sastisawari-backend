const db = require("../config/db");
const paymentDb = require("../config/paymentDb");
const ServiceModel = require("./service.model");
const { createHttpError, isValidUuid, normalizeUuid } = require("../utils/validation");
const { round2, normalizeVehicleCode } = require("../services/cabPricing.service");
const {
    canonicalizeFreightCategory,
    maskPhoneForPreAcceptance
} = require("../services/freightPricing.service");
const { generateParcelPIN } = require("../utils/orderId");

function parseFinite(raw, label) {
    if (raw === "" || raw === null || raw === undefined || typeof raw === "boolean") {
        throw createHttpError(`${label} must be a valid finite number`, 400);
    }
    const num = Number(raw);
    if (!Number.isFinite(num)) {
        throw createHttpError(`${label} must be a valid finite number`, 400);
    }
    return num;
}

function mapVehicleFareRow(row) {
    if (!row) return null;
    return {
        ...row,
        base_fare: Number(row.base_fare || 0),
        min_distance_km: Number(row.min_distance_km || 0),
        min_fare: Number(row.min_fare || 0),
        per_km_rate: Number(row.per_km_rate || 0),
        per_minute_rate: Number(row.per_minute_rate || 0),
        loader_rate_per_person: Number(row.loader_rate_per_person ?? 500),
        closed_body_surcharge: Number(row.closed_body_surcharge ?? 0),
        night_surcharge_flat: Number(row.night_surcharge_flat || 0),
        max_weight_kg_override: row.max_weight_kg_override != null ? Number(row.max_weight_kg_override) : null,
        max_volume_cbm: row.max_volume_cbm != null ? Number(row.max_volume_cbm) : null,
        is_active: row.is_active !== false
    };
}

function mapZoneFareRow(row) {
    if (!row) return null;
    return {
        ...row,
        base_fare: Number(row.base_fare || 0),
        min_distance_km: Number(row.min_distance_km || 0),
        min_fare: Number(row.min_fare || 0),
        per_km_rate: Number(row.per_km_rate || 0),
        per_minute_rate: Number(row.per_minute_rate || 0),
        loader_rate_per_person: Number(row.loader_rate_per_person ?? 500),
        closed_body_surcharge: Number(row.closed_body_surcharge ?? 0),
        night_surcharge_flat: Number(row.night_surcharge_flat || 0),
        is_active: row.is_active !== false
    };
}

function mapSettingsRow(row, svcRow = null) {
    const serviceEnabled = svcRow ? svcRow.status !== false : (row ? Boolean(row.service_enabled) : true);
    const biddingEnabled = svcRow ? svcRow.bidStatus !== false : (row ? Boolean(row.bidding_enabled) : true);
    return {
        id: row?.id || null,
        singleton_key: "default",
        service_enabled: serviceEnabled,
        bidding_enabled: biddingEnabled,
        fixed_price_auto_accept: Boolean(row?.fixed_price_auto_accept ?? false),
        search_timer_seconds: Number(row?.search_timer_seconds ?? 120),
        advance_booking_min_minutes: Number(row?.advance_booking_min_minutes ?? 0),
        pickup_otp_required: Boolean(row?.pickup_otp_required ?? false),
        pickup_photo_required: Boolean(row?.pickup_photo_required ?? false),
        delivery_otp_required: row ? Boolean(row.delivery_otp_required) : true,
        pod_photo_required: Boolean(row?.pod_photo_required ?? false),
        otp_max_attempts: Number(row?.otp_max_attempts ?? 5),
        otp_lockout_minutes: Number(row?.otp_lockout_minutes ?? 15),
        max_loaders: Number(row?.max_loaders ?? 4),
        loader_rate_per_person: Number(row?.loader_rate_per_person ?? 500),
        closed_body_surcharge: Number(row?.closed_body_surcharge ?? 400),
        passenger_assist_fee: Number(row?.passenger_assist_fee ?? 300),
        extra_stop_fee: Number(row?.extra_stop_fee ?? 250),
        waiting_free_minutes: Number(row?.waiting_free_minutes ?? 15),
        waiting_charge_per_min: Number(row?.waiting_charge_per_min ?? 15),
        fragile_surcharge: Number(row?.fragile_surcharge ?? 200),
        insurance_percent: Number(row?.insurance_percent ?? 1),
        max_declared_value: Number(row?.max_declared_value ?? 500000),
        max_weight_kg: Number(row?.max_weight_kg ?? 10000),
        receiver_pays_enabled: row ? Boolean(row.receiver_pays_enabled) : true,
        cod_fee: Number(row?.cod_fee ?? 0),
        max_delivery_attempts: Number(row?.max_delivery_attempts ?? 2),
        retry_fee: Number(row?.retry_fee ?? 300),
        return_to_origin_fee_percent: Number(row?.return_to_origin_fee_percent ?? 50),
        return_to_origin_min_fee: Number(row?.return_to_origin_min_fee ?? 300),
        default_min_bid_below_percent: Number(row?.default_min_bid_below_percent ?? 10),
        night_surcharge_enabled: Boolean(row?.night_surcharge_enabled ?? false),
        night_start_hour: Number(row?.night_start_hour ?? 22),
        night_end_hour: Number(row?.night_end_hour ?? 5),
        allowed_vehicle_codes: Array.isArray(row?.allowed_vehicle_codes) && row.allowed_vehicle_codes.length
            ? row.allowed_vehicle_codes
            : ["rickshaw_xs", "small_truck_s", "medium_truck_m", "large_truck_l", "closed_truck"],
        updated_at: row?.updated_at || null
    };
}

function sanitizeFreightDetailsForViewer(details, { isPassenger = false, isAssignedDriver = false } = {}) {
    if (!details) return null;
    if (isPassenger) return details;

    const { confirmation_pin, return_otp, ...safe } = details;
    if (!isAssignedDriver) {
        return {
            ...safe,
            sender_phone_masked: safe.sender_phone_masked ? maskPhoneForPreAcceptance(safe.sender_phone_masked) : null,
            receiver_phone_masked: safe.receiver_phone_masked ? maskPhoneForPreAcceptance(safe.receiver_phone_masked) : null
        };
    }
    return safe;
}

let tablesEnsured = false;
let ensurePromise = null;

const FreightModel = {
    sanitizeFreightDetailsForViewer,

    async ensureTables() {
        if (tablesEnsured) return;
        if (ensurePromise) return ensurePromise;

        ensurePromise = (async () => {
            try {
                await db.query("ALTER TYPE freight_vehicle_enum ADD VALUE IF NOT EXISTS 'heavy_truck_l'").catch(() => {});

                await db.query(`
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
                    )
                `);
                await db.query(
                    "INSERT INTO freight_settings (singleton_key) VALUES ('default') ON CONFLICT (singleton_key) DO NOTHING"
                );

                await db.query(`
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
                    )
                `);

                await db.query(`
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
                    ON CONFLICT (vehicle_type_code) DO NOTHING
                `);

                await db.query(`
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
                    )
                `);

                await db.query(`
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
                        ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                `);

                await db.query("CREATE INDEX IF NOT EXISTS idx_freight_booking_status ON freight_booking_details (freight_status)");
                await db.query("CREATE INDEX IF NOT EXISTS idx_freight_booking_vehicle ON freight_booking_details (vehicle_category)");
                await db.query("CREATE INDEX IF NOT EXISTS idx_freight_zone_fares_lookup ON freight_zone_fares (zone_id, LOWER(TRIM(vehicle_type_code)), is_active)");

                tablesEnsured = true;
            } finally {
                ensurePromise = null;
            }
        })();

        return ensurePromise;
    },

    // --- Freight Settings ---
    async getSettings(client = db) {
        if (client === db) {
            await this.ensureTables();
        }
        const [res, svcRes] = await Promise.all([
            client.query("SELECT * FROM freight_settings WHERE singleton_key = 'default' LIMIT 1"),
            ServiceModel.getServiceByKeyOrId("svc-freight").catch(() => null)
        ]);
        return mapSettingsRow(res.rows[0] || null, svcRes);
    },

    async updateSettings(payload = {}) {
        await this.ensureTables();
        const current = await this.getSettings();
        const merged = { ...current, ...(payload || {}) };

        const searchTimer = Math.round(parseFinite(merged.search_timer_seconds, "search_timer_seconds"));
        const advanceMins = Math.round(parseFinite(merged.advance_booking_min_minutes, "advance_booking_min_minutes"));
        const otpMaxAttempts = Math.round(parseFinite(merged.otp_max_attempts, "otp_max_attempts"));
        const otpLockoutMinutes = Math.round(parseFinite(merged.otp_lockout_minutes, "otp_lockout_minutes"));
        const maxLoaders = Math.round(parseFinite(merged.max_loaders, "max_loaders"));
        const loaderRate = round2(parseFinite(merged.loader_rate_per_person, "loader_rate_per_person"));
        const closedSurcharge = round2(parseFinite(merged.closed_body_surcharge, "closed_body_surcharge"));
        const assistFee = round2(parseFinite(merged.passenger_assist_fee, "passenger_assist_fee"));
        const extraStopFee = round2(parseFinite(merged.extra_stop_fee, "extra_stop_fee"));
        const waitFreeMins = Math.round(parseFinite(merged.waiting_free_minutes, "waiting_free_minutes"));
        const waitPerMin = round2(parseFinite(merged.waiting_charge_per_min, "waiting_charge_per_min"));
        const fragileSurcharge = round2(parseFinite(merged.fragile_surcharge, "fragile_surcharge"));
        const insurancePct = round2(parseFinite(merged.insurance_percent, "insurance_percent"));
        const maxDeclared = round2(parseFinite(merged.max_declared_value, "max_declared_value"));
        const maxWeight = round2(parseFinite(merged.max_weight_kg, "max_weight_kg"));
        const codFee = round2(parseFinite(merged.cod_fee, "cod_fee"));
        const maxAttempts = Math.round(parseFinite(merged.max_delivery_attempts, "max_delivery_attempts"));
        const retryFee = round2(parseFinite(merged.retry_fee, "retry_fee"));
        const rtoPct = round2(parseFinite(merged.return_to_origin_fee_percent, "return_to_origin_fee_percent"));
        const rtoMin = round2(parseFinite(merged.return_to_origin_min_fee, "return_to_origin_min_fee"));
        const bidDiscount = round2(parseFinite(merged.default_min_bid_below_percent, "default_min_bid_below_percent"));
        const nightStart = Math.round(parseFinite(merged.night_start_hour, "night_start_hour"));
        const nightEnd = Math.round(parseFinite(merged.night_end_hour, "night_end_hour"));

        if (searchTimer < 15 || searchTimer > 3600) throw createHttpError("search_timer_seconds must be 15–3600", 400);
        if (advanceMins < 0 || advanceMins > 43200) throw createHttpError("advance_booking_min_minutes must be 0–43200", 400);
        if (otpMaxAttempts < 1 || otpMaxAttempts > 20) throw createHttpError("otp_max_attempts must be 1–20", 400);
        if (otpLockoutMinutes < 1 || otpLockoutMinutes > 1440) throw createHttpError("otp_lockout_minutes must be 1–1440", 400);
        if (maxLoaders < 0 || maxLoaders > 10) throw createHttpError("max_loaders must be 0–10", 400);
        if (loaderRate < 0 || closedSurcharge < 0 || assistFee < 0 || extraStopFee < 0 || waitFreeMins < 0 || waitPerMin < 0 || fragileSurcharge < 0 || codFee < 0 || retryFee < 0 || rtoMin < 0 || maxDeclared < 0) {
            throw createHttpError("Monetary and fee settings must be >= 0", 400);
        }
        if (maxWeight <= 0) throw createHttpError("max_weight_kg must be > 0", 400);
        if (insurancePct < 0 || insurancePct > 50) throw createHttpError("insurance_percent must be 0–50", 400);
        if (maxAttempts < 1 || maxAttempts > 10) throw createHttpError("max_delivery_attempts must be 1–10", 400);
        if (rtoPct < 0 || rtoPct > 200) throw createHttpError("return_to_origin_fee_percent must be 0–200", 400);
        if (bidDiscount < 0 || bidDiscount > 100) throw createHttpError("default_min_bid_below_percent must be 0–100", 400);
        if (nightStart < 0 || nightStart > 23 || nightEnd < 0 || nightEnd > 23) {
            throw createHttpError("night_start_hour and night_end_hour must be 0–23", 400);
        }

        const allowedVehicles = Array.isArray(merged.allowed_vehicle_codes)
            ? [...new Set(merged.allowed_vehicle_codes.map(normalizeVehicleCode).filter(Boolean))]
            : current.allowed_vehicle_codes;
        if (allowedVehicles.length === 0) {
            throw createHttpError("At least one Freight vehicle category must remain enabled", 400);
        }

        const serviceEnabled = merged.service_enabled !== false;
        const biddingEnabled = merged.bidding_enabled !== false;

        const res = await db.query(
            `UPDATE freight_settings SET
                service_enabled = $1,
                bidding_enabled = $2,
                fixed_price_auto_accept = $3,
                search_timer_seconds = $4,
                advance_booking_min_minutes = $5,
                pickup_otp_required = $6,
                pickup_photo_required = $7,
                delivery_otp_required = $8,
                pod_photo_required = $9,
                otp_max_attempts = $10,
                otp_lockout_minutes = $11,
                max_loaders = $12,
                loader_rate_per_person = $13,
                closed_body_surcharge = $14,
                passenger_assist_fee = $15,
                extra_stop_fee = $16,
                waiting_free_minutes = $17,
                waiting_charge_per_min = $18,
                fragile_surcharge = $19,
                insurance_percent = $20,
                max_declared_value = $21,
                max_weight_kg = $22,
                receiver_pays_enabled = $23,
                cod_fee = $24,
                max_delivery_attempts = $25,
                retry_fee = $26,
                return_to_origin_fee_percent = $27,
                return_to_origin_min_fee = $28,
                default_min_bid_below_percent = $29,
                night_surcharge_enabled = $30,
                night_start_hour = $31,
                night_end_hour = $32,
                allowed_vehicle_codes = $33::jsonb,
                updated_at = CURRENT_TIMESTAMP
             WHERE singleton_key = 'default'
             RETURNING *`,
            [
                serviceEnabled,
                biddingEnabled,
                Boolean(merged.fixed_price_auto_accept),
                searchTimer,
                advanceMins,
                Boolean(merged.pickup_otp_required),
                Boolean(merged.pickup_photo_required),
                merged.delivery_otp_required !== false,
                Boolean(merged.pod_photo_required),
                otpMaxAttempts,
                otpLockoutMinutes,
                maxLoaders,
                loaderRate,
                closedSurcharge,
                assistFee,
                extraStopFee,
                waitFreeMins,
                waitPerMin,
                fragileSurcharge,
                insurancePct,
                maxDeclared,
                maxWeight,
                merged.receiver_pays_enabled !== false,
                codFee,
                maxAttempts,
                retryFee,
                rtoPct,
                rtoMin,
                bidDiscount,
                Boolean(merged.night_surcharge_enabled),
                nightStart,
                nightEnd,
                JSON.stringify(allowedVehicles)
            ]
        );

        await ServiceModel.updateService("svc-freight", {
            status: serviceEnabled,
            bidStatus: biddingEnabled
        }).catch(() => {});

        return mapSettingsRow(res.rows[0]);
    },

    // --- Global Freight Vehicle Fares ---
    async listVehicleFares() {
        await this.ensureTables();
        const res = await db.query("SELECT * FROM freight_vehicle_fares ORDER BY vehicle_type_code ASC");
        return res.rows.map(mapVehicleFareRow);
    },

    async findActiveVehicleFare(vehicleTypeCode, client = db) {
        const clean = normalizeVehicleCode(vehicleTypeCode);
        const canonical = canonicalizeFreightCategory(clean);
        const candidates = [...new Set([clean, canonical].filter(Boolean))];
        if (candidates.length === 0) return null;

        const res = await client.query(
            `SELECT * FROM freight_vehicle_fares
             WHERE LOWER(TRIM(vehicle_type_code)) = ANY($1::text[]) AND is_active = TRUE
             ORDER BY CASE WHEN LOWER(TRIM(vehicle_type_code)) = $2 THEN 0 ELSE 1 END
             LIMIT 1`,
            [candidates, clean]
        );
        return mapVehicleFareRow(res.rows[0]);
    },

    async findAnyVehicleFare(vehicleTypeCode, client = db) {
        const clean = normalizeVehicleCode(vehicleTypeCode);
        const canonical = canonicalizeFreightCategory(clean);
        const candidates = [...new Set([clean, canonical].filter(Boolean))];
        if (candidates.length === 0) return null;

        const res = await client.query(
            `SELECT * FROM freight_vehicle_fares
             WHERE LOWER(TRIM(vehicle_type_code)) = ANY($1::text[])
             ORDER BY CASE WHEN LOWER(TRIM(vehicle_type_code)) = $2 THEN 0 ELSE 1 END
             LIMIT 1`,
            [candidates, clean]
        );
        return mapVehicleFareRow(res.rows[0]);
    },

    async upsertVehicleFare(vehicleTypeCode, payload = {}) {
        await this.ensureTables();
        const code = normalizeVehicleCode(vehicleTypeCode);
        if (!code) throw createHttpError("vehicle_type_code is required", 400);

        const baseFare = parseFinite(payload.base_fare ?? 1200, "base_fare");
        const minDist = parseFinite(payload.min_distance_km ?? 5, "min_distance_km");
        const minFare = parseFinite(payload.min_fare ?? 1500, "min_fare");
        const perKmRate = parseFinite(payload.per_km_rate ?? 80, "per_km_rate");
        const perMinRate = parseFinite(payload.per_minute_rate ?? 5, "per_minute_rate");
        const loaderRate = parseFinite(payload.loader_rate_per_person ?? 500, "loader_rate_per_person");
        const closedSurcharge = parseFinite(payload.closed_body_surcharge ?? 400, "closed_body_surcharge");
        const nightFlat = parseFinite(payload.night_surcharge_flat ?? 0, "night_surcharge_flat");

        if (baseFare < 0 || minDist < 0 || minFare < 0 || perKmRate < 0 || perMinRate < 0 || loaderRate < 0 || closedSurcharge < 0 || nightFlat < 0) {
            throw createHttpError("Fare rates must be non-negative numbers", 400);
        }

        let maxWeight = null;
        if (payload.max_weight_kg_override !== undefined && payload.max_weight_kg_override !== null && String(payload.max_weight_kg_override).trim() !== "") {
            maxWeight = parseFinite(payload.max_weight_kg_override, "max_weight_kg_override");
            if (maxWeight <= 0) throw createHttpError("max_weight_kg_override must be greater than 0", 400);
            maxWeight = round2(maxWeight);
        }

        let maxVolume = null;
        if (payload.max_volume_cbm !== undefined && payload.max_volume_cbm !== null && String(payload.max_volume_cbm).trim() !== "") {
            maxVolume = parseFinite(payload.max_volume_cbm, "max_volume_cbm");
            if (maxVolume <= 0) throw createHttpError("max_volume_cbm must be greater than 0", 400);
            maxVolume = round2(maxVolume);
        }

        const isActive = payload.is_active !== false;
        const res = await db.query(
            `INSERT INTO freight_vehicle_fares (
                vehicle_type_code, base_fare, min_distance_km, min_fare, per_km_rate,
                per_minute_rate, loader_rate_per_person, closed_body_surcharge,
                night_surcharge_flat, max_weight_kg_override, max_volume_cbm, is_active, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, CURRENT_TIMESTAMP)
             ON CONFLICT (vehicle_type_code) DO UPDATE SET
                base_fare = EXCLUDED.base_fare,
                min_distance_km = EXCLUDED.min_distance_km,
                min_fare = EXCLUDED.min_fare,
                per_km_rate = EXCLUDED.per_km_rate,
                per_minute_rate = EXCLUDED.per_minute_rate,
                loader_rate_per_person = EXCLUDED.loader_rate_per_person,
                closed_body_surcharge = EXCLUDED.closed_body_surcharge,
                night_surcharge_flat = EXCLUDED.night_surcharge_flat,
                max_weight_kg_override = EXCLUDED.max_weight_kg_override,
                max_volume_cbm = EXCLUDED.max_volume_cbm,
                is_active = EXCLUDED.is_active,
                updated_at = CURRENT_TIMESTAMP
             RETURNING *`,
            [
                code, round2(baseFare), round2(minDist), round2(minFare), round2(perKmRate),
                round2(perMinRate), round2(loaderRate), round2(closedSurcharge),
                round2(nightFlat), maxWeight, maxVolume, isActive
            ]
        );
        return mapVehicleFareRow(res.rows[0]);
    },

    async deleteVehicleFare(vehicleTypeCode) {
        await this.ensureTables();
        const code = normalizeVehicleCode(vehicleTypeCode);
        const res = await db.query(
            "DELETE FROM freight_vehicle_fares WHERE LOWER(TRIM(vehicle_type_code)) = $1 RETURNING id",
            [code]
        );
        if (!res.rows[0]) throw createHttpError("Freight vehicle fare rule not found", 404);
        return true;
    },

    // --- Freight Zone Fare Overrides ---
    async listZoneFares() {
        await this.ensureTables();
        const res = await db.query(
            `SELECT fzf.*, oz.name AS zone_name, oz.city AS zone_city
             FROM freight_zone_fares fzf
             JOIN operational_zones oz ON oz.id = fzf.zone_id
             ORDER BY oz.city ASC, oz.name ASC, fzf.vehicle_type_code ASC`
        );
        return res.rows.map(mapZoneFareRow);
    },

    async findZoneFareOverride(zoneId, vehicleTypeCode, client = db) {
        if (!isValidUuid(zoneId)) return null;
        const clean = normalizeVehicleCode(vehicleTypeCode);
        const canonical = canonicalizeFreightCategory(clean);
        const candidates = [...new Set([clean, canonical].filter(Boolean))];
        if (candidates.length === 0) return null;

        const res = await client.query(
            `SELECT * FROM freight_zone_fares
             WHERE zone_id = $1 AND LOWER(TRIM(vehicle_type_code)) = ANY($2::text[]) AND is_active = TRUE
             ORDER BY CASE WHEN LOWER(TRIM(vehicle_type_code)) = $3 THEN 0 ELSE 1 END
             LIMIT 1`,
            [normalizeUuid(zoneId), candidates, clean]
        );
        return mapZoneFareRow(res.rows[0]);
    },

    async upsertZoneFare(payload = {}) {
        await this.ensureTables();
        const zoneId = normalizeUuid(payload.zone_id);
        if (!isValidUuid(zoneId)) throw createHttpError("Valid zone_id UUID is required", 400);

        const zoneRes = await db.query("SELECT id, name, city FROM operational_zones WHERE id = $1 LIMIT 1", [zoneId]);
        const zone = zoneRes.rows[0];
        if (!zone) throw createHttpError("Operational zone not found", 404);

        const code = normalizeVehicleCode(payload.vehicle_type_code);
        if (!code) throw createHttpError("vehicle_type_code is required", 400);

        const baseFare = parseFinite(payload.base_fare ?? 1200, "base_fare");
        const minDist = parseFinite(payload.min_distance_km ?? 5, "min_distance_km");
        const minFare = parseFinite(payload.min_fare ?? 1500, "min_fare");
        const perKmRate = parseFinite(payload.per_km_rate ?? 80, "per_km_rate");
        const perMinRate = parseFinite(payload.per_minute_rate ?? 5, "per_minute_rate");
        const loaderRate = parseFinite(payload.loader_rate_per_person ?? 500, "loader_rate_per_person");
        const closedSurcharge = parseFinite(payload.closed_body_surcharge ?? 400, "closed_body_surcharge");
        const nightFlat = parseFinite(payload.night_surcharge_flat ?? 0, "night_surcharge_flat");

        if (baseFare < 0 || minDist < 0 || minFare < 0 || perKmRate < 0 || perMinRate < 0 || loaderRate < 0 || closedSurcharge < 0 || nightFlat < 0) {
            throw createHttpError("Zone fare values must be non-negative", 400);
        }
        const isActive = payload.is_active !== false;

        const res = await db.query(
            `INSERT INTO freight_zone_fares (
                zone_id, vehicle_type_code, base_fare, min_distance_km, min_fare,
                per_km_rate, per_minute_rate, loader_rate_per_person, closed_body_surcharge,
                night_surcharge_flat, is_active, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CURRENT_TIMESTAMP)
             ON CONFLICT (zone_id, vehicle_type_code) DO UPDATE SET
                base_fare = EXCLUDED.base_fare,
                min_distance_km = EXCLUDED.min_distance_km,
                min_fare = EXCLUDED.min_fare,
                per_km_rate = EXCLUDED.per_km_rate,
                per_minute_rate = EXCLUDED.per_minute_rate,
                loader_rate_per_person = EXCLUDED.loader_rate_per_person,
                closed_body_surcharge = EXCLUDED.closed_body_surcharge,
                night_surcharge_flat = EXCLUDED.night_surcharge_flat,
                is_active = EXCLUDED.is_active,
                updated_at = CURRENT_TIMESTAMP
             RETURNING *`,
            [
                zoneId, code, round2(baseFare), round2(minDist), round2(minFare),
                round2(perKmRate), round2(perMinRate), round2(loaderRate), round2(closedSurcharge),
                round2(nightFlat), isActive
            ]
        );
        return {
            ...mapZoneFareRow(res.rows[0]),
            zone_name: zone.name,
            zone_city: zone.city
        };
    },

    async deleteZoneFare(id) {
        await this.ensureTables();
        if (!isValidUuid(id)) throw createHttpError("Valid freight zone fare UUID is required", 400);
        const res = await db.query("DELETE FROM freight_zone_fares WHERE id = $1 RETURNING id", [normalizeUuid(id)]);
        if (!res.rows[0]) throw createHttpError("Freight zone fare override not found", 404);
        return true;
    },

    // --- Booking Snapshot Persistence ---
    async saveFreightBookingDetails(rideId, details, client = db) {
        const res = await client.query(
            `INSERT INTO freight_booking_details (
                ride_id, vehicle_category, vehicle_base_charge, loaders_count, loaders_charge,
                cargo_description, cargo_photo_url, pickup_urgency, closed_body_required, passenger_assist_ride,
                cargo_type, weight_kg, dimensions_cm, packages_count, is_fragile,
                declared_value, insurance_requested, special_instructions,
                sender_name, sender_phone_masked, receiver_name, receiver_phone_masked,
                receiver_pays, payment_responsibility, cod_amount,
                zone_id, zone_name, pricing_source, recommended_fare, min_allowed_fare,
                extra_stops_charge, closed_body_surcharge, passenger_assist_charge,
                waiting_charge_per_min, fare_breakdown,
                pickup_otp_required, pickup_photo_required, delivery_otp_required,
                confirmation_pin, pod_photo_required, freight_status, max_delivery_attempts,
                updated_at
             ) VALUES (
                $1, $2, $3, $4, $5,
                $6, $7, $8, $9, $10,
                $11, $12, $13, $14, $15,
                $16, $17, $18,
                $19, $20, $21, $22,
                $23, $24, $25,
                $26, $27, $28, $29, $30,
                $31, $32, $33,
                $34, $35::jsonb,
                $36, $37, $38,
                $39, $40, 'pending_pickup', $41,
                CURRENT_TIMESTAMP
             ) RETURNING *`,
            [
                rideId,
                details.vehicle_category,
                details.vehicle_base_charge,
                details.loaders_count ?? 0,
                details.loaders_charge ?? 0,
                details.cargo_description,
                details.cargo_photo_url || null,
                details.pickup_urgency || "within_20_mins",
                Boolean(details.closed_body_required),
                Boolean(details.passenger_assist_ride),
                details.cargo_type || null,
                details.weight_kg ?? null,
                details.dimensions_cm || null,
                details.packages_count ?? 1,
                Boolean(details.is_fragile),
                details.declared_value ?? 0,
                Boolean(details.insurance_requested),
                details.special_instructions || null,
                details.sender_name || null,
                details.sender_phone_masked || null,
                details.receiver_name || null,
                details.receiver_phone_masked || null,
                Boolean(details.receiver_pays),
                details.payment_responsibility || "sender",
                details.cod_amount ?? 0,
                details.zone_id || null,
                details.zone_name || null,
                details.pricing_source || "vehicle_default",
                details.recommended_fare ?? null,
                details.min_allowed_fare ?? null,
                details.extra_stops_charge ?? 0,
                details.closed_body_surcharge ?? 0,
                details.passenger_assist_charge ?? 0,
                details.waiting_charge_per_min ?? 0,
                JSON.stringify(details.fare_breakdown || {}),
                Boolean(details.pickup_otp_required),
                Boolean(details.pickup_photo_required),
                details.delivery_otp_required !== false,
                details.confirmation_pin || generateParcelPIN(),
                Boolean(details.pod_photo_required),
                details.max_delivery_attempts ?? 2
            ]
        );
        return res.rows[0];
    },

    async getFreightDetails(rideId, client = db) {
        const res = await client.query(
            "SELECT * FROM freight_booking_details WHERE ride_id = $1 LIMIT 1",
            [rideId]
        );
        return res.rows[0] || null;
    },

    async getFreightDetailsByRideIds(rideIds = [], client = db) {
        const normalizedIds = [...new Set((rideIds || []).filter((id) => isValidUuid(id)).map(normalizeUuid))];
        if (normalizedIds.length === 0) return {};
        const res = await client.query(
            "SELECT * FROM freight_booking_details WHERE ride_id = ANY($1::uuid[])",
            [normalizedIds]
        );
        const map = {};
        for (const row of res.rows) {
            map[row.ride_id] = row;
        }
        return map;
    },

    // Pickup / loading confirmation (checks Pickup OTP & POP photo if enabled)
    async startFreightTrip(rideId, driverUserId, { otp = null, pickup_photo_url = null } = {}) {
        const normalizedRideId = normalizeUuid(rideId);
        const normalizedDriverId = normalizeUuid(driverUserId);
        const settings = await this.getSettings();
        const maxAttempts = Number(settings.otp_max_attempts || 5);
        const lockoutMinutes = Number(settings.otp_lockout_minutes || 15);

        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            const rideRes = await client.query(
                "SELECT * FROM rides WHERE id = $1 AND driver_user_id = $2 FOR UPDATE",
                [normalizedRideId, normalizedDriverId]
            );
            const ride = rideRes.rows[0];
            if (!ride) throw createHttpError("Ride not found or driver not assigned", 404);
            if (!["accepted", "arrived"].includes(ride.status)) {
                throw createHttpError(`Cannot start Freight trip from status '${ride.status}'`, 400);
            }

            const freightRes = await client.query(
                "SELECT * FROM freight_booking_details WHERE ride_id = $1 FOR UPDATE",
                [normalizedRideId]
            );
            const freight = freightRes.rows[0];
            if (!freight) throw createHttpError("Freight booking details not found", 404);

            if (freight.pickup_otp_required) {
                if (freight.pickup_otp_locked_until && new Date(freight.pickup_otp_locked_until).getTime() > Date.now()) {
                    throw createHttpError("Too many invalid Pickup OTP attempts. Please try again later.", 429);
                }
                const cleanOtp = String(otp || "").trim();
                if (!cleanOtp) {
                    throw createHttpError("Pickup OTP is required to verify cargo handover and start Freight trip", 400);
                }
                if (ride.ride_start_otp !== cleanOtp) {
                    const nextFail = Number(freight.pickup_otp_failed_attempts || 0) + 1;
                    const lockUntil = nextFail >= maxAttempts
                        ? new Date(Date.now() + lockoutMinutes * 60000).toISOString()
                        : null;
                    await client.query(
                        `UPDATE freight_booking_details
                         SET pickup_otp_failed_attempts = $2,
                             pickup_otp_locked_until = $3,
                             updated_at = CURRENT_TIMESTAMP
                         WHERE ride_id = $1`,
                        [normalizedRideId, nextFail, lockUntil]
                    );
                    await client.query("COMMIT");
                    if (lockUntil) {
                        throw createHttpError(`Too many invalid Pickup OTP attempts. Locked for ${lockoutMinutes} minutes.`, 429);
                    }
                    throw createHttpError(`Invalid Pickup OTP entered (${maxAttempts - nextFail} attempts remaining)`, 400);
                }
            }

            const cleanPopUrl = pickup_photo_url ? String(pickup_photo_url).trim() : null;
            if (freight.pickup_photo_required && !cleanPopUrl && !freight.pickup_photo_url) {
                throw createHttpError("Proof-of-Pickup (POP) cargo photo URL is required to start Freight trip", 400);
            }

            const updatedRideRes = await client.query(
                `UPDATE rides
                 SET status = 'ongoing', started_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                 RETURNING *`,
                [normalizedRideId]
            );
            const updatedFreightRes = await client.query(
                `UPDATE freight_booking_details
                 SET freight_status = 'in_transit',
                     pickup_verified_at = CURRENT_TIMESTAMP,
                     pickup_photo_url = COALESCE($2, pickup_photo_url),
                     pickup_otp_failed_attempts = 0,
                     pickup_otp_locked_until = NULL,
                     delivery_attempt_count = GREATEST(delivery_attempt_count, 1),
                     cod_amount = CASE WHEN receiver_pays THEN COALESCE(NULLIF(cod_amount, 0), $3) ELSE 0.00 END,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE ride_id = $1
                 RETURNING *`,
                [normalizedRideId, cleanPopUrl, Number(ride.agreed_fare ?? ride.passenger_proposed_fare ?? 0)]
            );

            await client.query("COMMIT");
            return {
                ride: updatedRideRes.rows[0],
                freight: updatedFreightRes.rows[0]
            };
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    },

    // Delivery completion: checks Delivery PIN, POD photo, recipient confirmation, waiting demurrage, COD collection
    async completeFreightDelivery(rideId, driverUserId, {
        delivery_otp = null,
        proof_of_delivery_photo = null,
        recipient_confirmed_name = null,
        recipient_relationship = null,
        delivery_notes = null,
        pod_latitude = null,
        pod_longitude = null,
        cod_collected = null,
        cod_collected_amount = null,
        actual_waiting_mins = null,
        actual_distance_km = null,
        actual_duration_mins = null
    } = {}) {
        const normalizedRideId = normalizeUuid(rideId);
        const normalizedDriverId = normalizeUuid(driverUserId);
        const settings = await this.getSettings();
        const maxAttempts = Number(settings.otp_max_attempts || 5);
        const lockoutMinutes = Number(settings.otp_lockout_minutes || 15);

        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            const rideRes = await client.query(
                "SELECT * FROM rides WHERE id = $1 AND driver_user_id = $2 FOR UPDATE",
                [normalizedRideId, normalizedDriverId]
            );
            const ride = rideRes.rows[0];
            if (!ride || ride.status !== "ongoing") {
                await client.query("ROLLBACK");
                return null;
            }

            const freightRes = await client.query(
                "SELECT * FROM freight_booking_details WHERE ride_id = $1 FOR UPDATE",
                [normalizedRideId]
            );
            const freight = freightRes.rows[0];
            if (!freight) throw createHttpError("Freight booking details not found", 404);
            if (freight.freight_status === "returning_to_origin" || freight.freight_status === "returned_to_origin") {
                throw createHttpError("Freight order is in Return-to-Origin flow; use complete-return endpoint", 400);
            }

            if (freight.delivery_otp_required !== false) {
                if (freight.delivery_otp_locked_until && new Date(freight.delivery_otp_locked_until).getTime() > Date.now()) {
                    throw createHttpError("Too many invalid Delivery PIN attempts. Please try again later.", 429);
                }
                const cleanPin = String(delivery_otp || "").trim();
                if (!cleanPin) {
                    throw createHttpError("Delivery handover PIN (delivery_otp) is required to complete Freight delivery", 400);
                }
                if (freight.confirmation_pin && freight.confirmation_pin !== cleanPin) {
                    const nextFail = Number(freight.delivery_otp_failed_attempts || 0) + 1;
                    const lockUntil = nextFail >= maxAttempts
                        ? new Date(Date.now() + lockoutMinutes * 60000).toISOString()
                        : null;
                    await client.query(
                        `UPDATE freight_booking_details
                         SET delivery_otp_failed_attempts = $2,
                             delivery_otp_locked_until = $3,
                             updated_at = CURRENT_TIMESTAMP
                         WHERE ride_id = $1`,
                        [normalizedRideId, nextFail, lockUntil]
                    );
                    await client.query("COMMIT");
                    if (lockUntil) {
                        throw createHttpError(`Too many invalid Delivery PIN attempts. Locked for ${lockoutMinutes} minutes.`, 429);
                    }
                    throw createHttpError(`Invalid Delivery handover PIN (${maxAttempts - nextFail} attempts remaining)`, 400);
                }
            }

            const cleanPodUrl = proof_of_delivery_photo ? String(proof_of_delivery_photo).trim() : null;
            if (freight.pod_photo_required && !cleanPodUrl && !freight.pod_photo_url) {
                throw createHttpError("Proof-of-Delivery (POD) photo URL is required to complete Freight delivery", 400);
            }

            // Waiting / demurrage surcharge
            const parsedWaitMins = actual_waiting_mins != null && actual_waiting_mins !== ""
                ? Math.max(0, Math.round(Number(actual_waiting_mins) || 0))
                : 0;
            const freeMins = Number(settings.waiting_free_minutes ?? 15);
            const waitPerMin = Number(freight.waiting_charge_per_min || settings.waiting_charge_per_min || 0);
            const billableWaitMins = Math.max(0, parsedWaitMins - freeMins);
            const waitingSurcharge = round2(billableWaitMins * waitPerMin);

            const cleanRecipient = recipient_confirmed_name
                ? String(recipient_confirmed_name).trim().slice(0, 100)
                : freight.receiver_name;
            const cleanRel = recipient_relationship
                ? String(recipient_relationship).trim().slice(0, 50)
                : null;
            const cleanNotes = delivery_notes ? String(delivery_notes).trim().slice(0, 500) : null;

            const baseFare = round2(ride.agreed_fare ?? ride.passenger_proposed_fare ?? 0);
            const finalFare = round2(baseFare + waitingSurcharge);

            let isCodCollected = Boolean(freight.cod_collected);
            let codAmountFinal = round2(freight.cod_collected_amount || 0);
            let nextPaymentStatus = ride.payment_status || "pending";

            if (freight.receiver_pays) {
                const codFlag = cod_collected === undefined ? true : Boolean(cod_collected);
                if (!codFlag) {
                    throw createHttpError("Cash on Delivery payment must be collected from the consignee to complete Freight delivery", 400);
                }
                const collectedVal = cod_collected_amount != null && cod_collected_amount !== ""
                    ? Number(cod_collected_amount)
                    : finalFare;
                if (!Number.isFinite(collectedVal) || collectedVal < finalFare) {
                    throw createHttpError(`Collected COD amount must be at least Rs ${finalFare}`, 400);
                }
                isCodCollected = true;
                codAmountFinal = round2(collectedVal);
                nextPaymentStatus = "paid";
            } else if (ride.payment_method === "cash") {
                nextPaymentStatus = "paid";
            }

            const updatedFreightRes = await client.query(
                `UPDATE freight_booking_details
                 SET pod_photo_url = COALESCE($2, pod_photo_url),
                     pod_uploaded_at = CASE WHEN $2 IS NOT NULL THEN CURRENT_TIMESTAMP ELSE pod_uploaded_at END,
                     pod_latitude = COALESCE($3, pod_latitude),
                     pod_longitude = COALESCE($4, pod_longitude),
                     recipient_confirmed_name = $5,
                     recipient_relationship = COALESCE($6, recipient_relationship),
                     delivery_notes = COALESCE($7, delivery_notes),
                     actual_waiting_mins = $8,
                     waiting_surcharge = $9,
                     delivery_verified_at = CURRENT_TIMESTAMP,
                     delivery_otp_failed_attempts = 0,
                     delivery_otp_locked_until = NULL,
                     freight_status = 'delivered',
                     cod_amount = CASE WHEN receiver_pays THEN $10 ELSE cod_amount END,
                     cod_collected = $11,
                     cod_collected_amount = $12,
                     cod_collected_at = CASE WHEN $11 THEN COALESCE(cod_collected_at, CURRENT_TIMESTAMP) ELSE cod_collected_at END,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE ride_id = $1
                 RETURNING *`,
                [
                    normalizedRideId,
                    cleanPodUrl,
                    pod_latitude != null ? Number(pod_latitude) : null,
                    pod_longitude != null ? Number(pod_longitude) : null,
                    cleanRecipient,
                    cleanRel,
                    cleanNotes,
                    parsedWaitMins,
                    waitingSurcharge,
                    finalFare,
                    isCodCollected,
                    codAmountFinal
                ]
            );

            await client.query(
                "SELECT pg_advisory_xact_lock(hashtext('driver_booking:' || $1::text))",
                [normalizedDriverId]
            );

            const updatedRideRes = await client.query(
                `UPDATE rides
                 SET status = 'completed',
                     agreed_fare = $2,
                     actual_distance_km = COALESCE($3, actual_distance_km, estimated_distance_km),
                     actual_duration_mins = COALESCE($4, actual_duration_mins, estimated_duration_mins),
                     payment_status = $5,
                     completed_at = CURRENT_TIMESTAMP,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1 AND driver_user_id = $6 AND status = 'ongoing'
                 RETURNING *`,
                [
                    normalizedRideId,
                    finalFare,
                    actual_distance_km != null ? Number(actual_distance_km) : null,
                    actual_duration_mins != null ? Number(actual_duration_mins) : null,
                    nextPaymentStatus,
                    normalizedDriverId
                ]
            );

            await client.query("COMMIT");
            return {
                ride: updatedRideRes.rows[0],
                freight: updatedFreightRes.rows[0]
            };
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    },

    // Mark Freight delivery attempt failed -> failed / retry_scheduled
    async markDeliveryFailed(rideId, driverUserId, { reason, schedule_retry = false, next_retry_at = null } = {}) {
        const normalizedRideId = normalizeUuid(rideId);
        const normalizedDriverId = normalizeUuid(driverUserId);
        const cleanReason = String(reason || "").trim();
        if (cleanReason.length < 3) {
            throw createHttpError("Delivery failure reason is required (min 3 characters)", 400);
        }

        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");
            const rideRes = await client.query(
                "SELECT * FROM rides WHERE id = $1 AND driver_user_id = $2 FOR UPDATE",
                [normalizedRideId, normalizedDriverId]
            );
            const ride = rideRes.rows[0];
            if (!ride || ride.service_type !== "freight") {
                throw createHttpError("Freight ride not found or driver not assigned", 404);
            }
            if (ride.status !== "ongoing") {
                throw createHttpError(`Cannot mark delivery failed from ride status '${ride.status}'`, 400);
            }

            const fRes = await client.query("SELECT * FROM freight_booking_details WHERE ride_id = $1 FOR UPDATE", [normalizedRideId]);
            const freight = fRes.rows[0];
            if (!freight) throw createHttpError("Freight booking details not found", 404);
            if (["delivered", "returned_to_origin"].includes(freight.freight_status)) {
                throw createHttpError(`Cannot fail a Freight order already '${freight.freight_status}'`, 400);
            }

            let parsedRetryAt = null;
            if (next_retry_at) {
                const dt = new Date(next_retry_at);
                if (Number.isNaN(dt.getTime()) || dt.getTime() <= Date.now()) {
                    throw createHttpError("next_retry_at must be a valid future ISO timestamp", 400);
                }
                parsedRetryAt = dt.toISOString();
            }

            const attemptsUsed = Math.max(1, Number(freight.delivery_attempt_count || 1));
            const maxAttempts = Number(freight.max_delivery_attempts || 2);
            const canScheduleRetry = Boolean(schedule_retry) && attemptsUsed < maxAttempts;
            const nextStatus = canScheduleRetry ? "retry_scheduled" : "delivery_failed";

            const updatedFreightRes = await client.query(
                `UPDATE freight_booking_details
                 SET freight_status = $2,
                     failed_reason = $3,
                     failed_at = CURRENT_TIMESTAMP,
                     next_retry_at = $4,
                     delivery_attempt_count = $5,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE ride_id = $1
                 RETURNING *`,
                [normalizedRideId, nextStatus, cleanReason.slice(0, 500), parsedRetryAt, attemptsUsed]
            );

            await client.query("COMMIT");
            return { ride, freight: updatedFreightRes.rows[0] };
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    },

    async retryDelivery(rideId, actorUserId) {
        const normalizedRideId = normalizeUuid(rideId);
        const normalizedActor = normalizeUuid(actorUserId);
        const settings = await this.getSettings();
        const retryFee = round2(settings.retry_fee || 0);

        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");
            const rideRes = await client.query("SELECT * FROM rides WHERE id = $1 FOR UPDATE", [normalizedRideId]);
            const ride = rideRes.rows[0];
            if (!ride || ride.service_type !== "freight") {
                throw createHttpError("Freight ride not found", 404);
            }
            const isOwner = normalizeUuid(ride.passenger_user_id) === normalizedActor || normalizeUuid(ride.driver_user_id) === normalizedActor;
            if (!isOwner) throw createHttpError("Not authorized to retry Freight delivery", 403);
            if (ride.status !== "ongoing") throw createHttpError("Freight delivery must be in progress to schedule retry", 400);

            const fRes = await client.query("SELECT * FROM freight_booking_details WHERE ride_id = $1 FOR UPDATE", [normalizedRideId]);
            const freight = fRes.rows[0];
            if (!freight) throw createHttpError("Freight booking details not found", 404);
            if (!["delivery_failed", "retry_scheduled"].includes(freight.freight_status)) {
                throw createHttpError(`Retry only allowed after failed delivery (current: ${freight.freight_status})`, 400);
            }
            if (Number(freight.delivery_attempt_count || 0) >= Number(freight.max_delivery_attempts || 2)) {
                throw createHttpError("Maximum delivery attempts reached; initiate Return-to-Origin instead", 400);
            }

            const newAgreedFare = round2(Number(ride.agreed_fare ?? ride.passenger_proposed_fare ?? 0) + retryFee);
            const updatedRideRes = await client.query(
                `UPDATE rides SET agreed_fare = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *`,
                [normalizedRideId, newAgreedFare]
            );
            const updatedFreightRes = await client.query(
                `UPDATE freight_booking_details
                 SET freight_status = 'in_transit',
                     delivery_attempt_count = delivery_attempt_count + 1,
                     cod_amount = CASE WHEN receiver_pays THEN $2 ELSE cod_amount END,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE ride_id = $1
                 RETURNING *`,
                [normalizedRideId, newAgreedFare]
            );

            await client.query("COMMIT");
            return { ride: updatedRideRes.rows[0], freight: updatedFreightRes.rows[0], retry_fee_added: retryFee };
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    },

    async initiateReturnToOrigin(rideId, actorUserId, { reason = null } = {}) {
        const normalizedRideId = normalizeUuid(rideId);
        const normalizedActor = normalizeUuid(actorUserId);
        const settings = await this.getSettings();

        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");
            const rideRes = await client.query("SELECT * FROM rides WHERE id = $1 FOR UPDATE", [normalizedRideId]);
            const ride = rideRes.rows[0];
            if (!ride || ride.service_type !== "freight") throw createHttpError("Freight ride not found", 404);
            const isOwner = normalizeUuid(ride.passenger_user_id) === normalizedActor || normalizeUuid(ride.driver_user_id) === normalizedActor;
            if (!isOwner) throw createHttpError("Not authorized to initiate Return-to-Origin", 403);
            if (ride.status !== "ongoing") throw createHttpError("Freight ride must be ongoing to initiate Return-to-Origin", 400);

            const fRes = await client.query("SELECT * FROM freight_booking_details WHERE ride_id = $1 FOR UPDATE", [normalizedRideId]);
            const freight = fRes.rows[0];
            if (!freight) throw createHttpError("Freight booking details not found", 404);
            if (!["delivery_failed", "retry_scheduled"].includes(freight.freight_status)) {
                throw createHttpError(`Return-to-Origin requires failed delivery first (current: ${freight.freight_status})`, 400);
            }

            const baseFare = Number(ride.agreed_fare ?? ride.passenger_proposed_fare ?? 0);
            const computedReturnFee = Math.max(
                round2((baseFare * Number(settings.return_to_origin_fee_percent || 50)) / 100),
                round2(settings.return_to_origin_min_fee || 0)
            );
            const returnOtp = generateParcelPIN();

            const updatedFreightRes = await client.query(
                `UPDATE freight_booking_details
                 SET freight_status = 'returning_to_origin',
                     return_initiated_at = CURRENT_TIMESTAMP,
                     return_fare = $2,
                     return_otp = $3,
                     failed_reason = COALESCE($4, failed_reason),
                     updated_at = CURRENT_TIMESTAMP
                 WHERE ride_id = $1
                 RETURNING *`,
                [normalizedRideId, computedReturnFee, returnOtp, reason ? String(reason).trim().slice(0, 500) : null]
            );

            await client.query("COMMIT");
            return { ride, freight: updatedFreightRes.rows[0], return_fare: computedReturnFee };
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    },

    async completeReturnToSender(rideId, driverUserId, {
        return_otp = null,
        proof_of_delivery_photo = null,
        return_confirmed_to = null,
        delivery_notes = null
    } = {}) {
        const normalizedRideId = normalizeUuid(rideId);
        const normalizedDriverId = normalizeUuid(driverUserId);
        const settings = await this.getSettings();
        const maxAttempts = Number(settings.otp_max_attempts || 5);
        const lockoutMinutes = Number(settings.otp_lockout_minutes || 15);

        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");
            const rideRes = await client.query(
                "SELECT * FROM rides WHERE id = $1 AND driver_user_id = $2 FOR UPDATE",
                [normalizedRideId, normalizedDriverId]
            );
            const ride = rideRes.rows[0];
            if (!ride || ride.service_type !== "freight" || ride.status !== "ongoing") {
                throw createHttpError("Ongoing Freight ride not found for driver", 404);
            }

            const fRes = await client.query("SELECT * FROM freight_booking_details WHERE ride_id = $1 FOR UPDATE", [normalizedRideId]);
            const freight = fRes.rows[0];
            if (!freight || freight.freight_status !== "returning_to_origin") {
                throw createHttpError("Freight ride must be in 'returning_to_origin' status", 400);
            }

            if (freight.return_otp) {
                if (freight.return_otp_locked_until && new Date(freight.return_otp_locked_until).getTime() > Date.now()) {
                    throw createHttpError("Too many invalid Return PIN attempts. Try again later.", 429);
                }
                const cleanPin = String(return_otp || "").trim();
                if (!cleanPin) {
                    throw createHttpError("return_otp is required to confirm Freight return to sender", 400);
                }
                if (freight.return_otp !== cleanPin) {
                    const nextFail = Number(freight.return_otp_failed_attempts || 0) + 1;
                    const lockUntil = nextFail >= maxAttempts
                        ? new Date(Date.now() + lockoutMinutes * 60000).toISOString()
                        : null;
                    await client.query(
                        `UPDATE freight_booking_details
                         SET return_otp_failed_attempts = $2,
                             return_otp_locked_until = $3,
                             updated_at = CURRENT_TIMESTAMP
                         WHERE ride_id = $1`,
                        [normalizedRideId, nextFail, lockUntil]
                    );
                    await client.query("COMMIT");
                    if (lockUntil) {
                        throw createHttpError(`Too many invalid Return PIN attempts. Locked for ${lockoutMinutes} minutes.`, 429);
                    }
                    throw createHttpError(`Invalid Return PIN (${maxAttempts - nextFail} attempts remaining)`, 400);
                }
            }

            const finalFare = round2(Number(ride.agreed_fare ?? ride.passenger_proposed_fare ?? 0) + Number(freight.return_fare || 0));
            const updatedFreightRes = await client.query(
                `UPDATE freight_booking_details
                 SET freight_status = 'returned_to_origin',
                     return_completed_at = CURRENT_TIMESTAMP,
                     pod_photo_url = COALESCE($2, pod_photo_url),
                     pod_uploaded_at = CASE WHEN $2 IS NOT NULL THEN CURRENT_TIMESTAMP ELSE pod_uploaded_at END,
                     return_confirmed_to = COALESCE($3, sender_name, 'Consignor'),
                     delivery_notes = COALESCE($4, delivery_notes),
                     updated_at = CURRENT_TIMESTAMP
                 WHERE ride_id = $1
                 RETURNING *`,
                [
                    normalizedRideId,
                    proof_of_delivery_photo ? String(proof_of_delivery_photo).trim() : null,
                    return_confirmed_to ? String(return_confirmed_to).trim().slice(0, 100) : null,
                    delivery_notes ? String(delivery_notes).trim().slice(0, 500) : null
                ]
            );

            await client.query(
                "SELECT pg_advisory_xact_lock(hashtext('driver_booking:' || $1::text))",
                [normalizedDriverId]
            );

            const updatedRideRes = await client.query(
                `UPDATE rides
                 SET status = 'completed',
                     agreed_fare = $2,
                     payment_status = CASE WHEN payment_method = 'cash' THEN 'paid' ELSE payment_status END,
                     completed_at = CURRENT_TIMESTAMP,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                 RETURNING *`,
                [normalizedRideId, finalFare]
            );

            await client.query("COMMIT");
            return { ride: updatedRideRes.rows[0], freight: updatedFreightRes.rows[0] };
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    }
};

module.exports = FreightModel;
