const db = require("../config/db");
const paymentDb = require("../config/paymentDb");
const ServiceModel = require("./service.model");
const { createHttpError, isValidUuid, normalizeUuid } = require("../utils/validation");
const { round2, normalizeVehicleCode } = require("../services/cabPricing.service");
const {
    DEFAULT_WEIGHT_TIERS,
    normalizeWeightTiers,
    maskPhoneForPreAcceptance
} = require("../services/parcelPricing.service");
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
        night_surcharge_flat: Number(row.night_surcharge_flat || 0),
        max_weight_kg_override: row.max_weight_kg_override != null ? Number(row.max_weight_kg_override) : null,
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
        search_timer_seconds: Number(row?.search_timer_seconds ?? 120),
        pickup_otp_required: Boolean(row?.pickup_otp_required ?? false),
        delivery_otp_required: row ? Boolean(row.delivery_otp_required) : true,
        pod_photo_required: Boolean(row?.pod_photo_required ?? false),
        otp_max_attempts: Number(row?.otp_max_attempts ?? 5),
        otp_lockout_minutes: Number(row?.otp_lockout_minutes ?? 15),
        to_door_fee: Number(row?.to_door_fee ?? 30),
        to_building_fee: Number(row?.to_building_fee ?? 0),
        fragile_surcharge: Number(row?.fragile_surcharge ?? 50),
        insurance_percent: Number(row?.insurance_percent ?? 1),
        max_declared_value: Number(row?.max_declared_value ?? 100000),
        receiver_pays_enabled: row ? Boolean(row.receiver_pays_enabled) : true,
        cod_fee: Number(row?.cod_fee ?? 0),
        max_delivery_attempts: Number(row?.max_delivery_attempts ?? 2),
        retry_fee: Number(row?.retry_fee ?? 0),
        return_to_sender_fee_percent: Number(row?.return_to_sender_fee_percent ?? 50),
        return_to_sender_min_fee: Number(row?.return_to_sender_min_fee ?? 50),
        default_min_bid_below_percent: Number(row?.default_min_bid_below_percent ?? 10),
        night_surcharge_enabled: Boolean(row?.night_surcharge_enabled ?? false),
        night_start_hour: Number(row?.night_start_hour ?? 22),
        night_end_hour: Number(row?.night_end_hour ?? 5),
        allowed_vehicle_codes: Array.isArray(row?.allowed_vehicle_codes)
            ? row.allowed_vehicle_codes
            : ["bike", "rikshaw", "car"],
        weight_tiers: normalizeWeightTiers(row?.weight_tiers),
        updated_at: row?.updated_at || null
    };
}

function sanitizeParcelDetailsForViewer(details, { isPassenger = false, isAssignedDriver = false } = {}) {
    if (!details) return null;
    if (isPassenger) return details;

    const { confirmation_pin, return_otp, ...safe } = details;
    if (!isAssignedDriver) {
        return {
            ...safe,
            sender_phone_masked: maskPhoneForPreAcceptance(safe.sender_phone_masked),
            receiver_phone_masked: maskPhoneForPreAcceptance(safe.receiver_phone_masked)
        };
    }
    return safe;
}

let tablesEnsured = false;
let ensurePromise = null;

const ParcelModel = {
    sanitizeParcelDetailsForViewer,

    async ensureTables() {
        if (tablesEnsured) return;
        if (ensurePromise) return ensurePromise;

        ensurePromise = (async () => {
            try {
                await db.query("ALTER TYPE parcel_weight_tier_enum ADD VALUE IF NOT EXISTS 'heavy_30kg'").catch(() => {});

                await db.query(`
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
                        weight_tiers JSONB NOT NULL DEFAULT '${JSON.stringify(DEFAULT_WEIGHT_TIERS)}'::jsonb,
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

                    INSERT INTO parcel_settings (singleton_key)
                    VALUES ('default')
                    ON CONFLICT (singleton_key) DO NOTHING;
                `);
                tablesEnsured = true;
            } finally {
                ensurePromise = null;
            }
        })();

        return ensurePromise;
    },

    // --- Parcel Settings ---
    async getSettings(client = db) {
        const [res, svcRow] = await Promise.all([
            client.query("SELECT * FROM parcel_settings WHERE singleton_key = 'default' LIMIT 1"),
            ServiceModel.getService("svc-parcel").catch(() => null)
        ]);
        return mapSettingsRow(res.rows[0] || null, svcRow);
    },

    async upsertSettings(payload = {}) {
        const existing = await this.getSettings();

        const serviceEnabled = payload.service_enabled !== undefined ? Boolean(payload.service_enabled) : existing.service_enabled;
        const biddingEnabled = payload.bidding_enabled !== undefined ? Boolean(payload.bidding_enabled) : existing.bidding_enabled;
        const searchTimer = parseFinite(payload.search_timer_seconds ?? existing.search_timer_seconds, "search_timer_seconds");
        const pickupOtpRequired = payload.pickup_otp_required !== undefined ? Boolean(payload.pickup_otp_required) : existing.pickup_otp_required;
        const deliveryOtpRequired = payload.delivery_otp_required !== undefined ? Boolean(payload.delivery_otp_required) : existing.delivery_otp_required;
        const podPhotoRequired = payload.pod_photo_required !== undefined ? Boolean(payload.pod_photo_required) : existing.pod_photo_required;
        const otpMaxAttempts = parseFinite(payload.otp_max_attempts ?? existing.otp_max_attempts, "otp_max_attempts");
        const otpLockoutMinutes = parseFinite(payload.otp_lockout_minutes ?? existing.otp_lockout_minutes, "otp_lockout_minutes");
        const toDoorFee = parseFinite(payload.to_door_fee ?? existing.to_door_fee, "to_door_fee");
        const toBuildingFee = parseFinite(payload.to_building_fee ?? existing.to_building_fee, "to_building_fee");
        const fragileSurcharge = parseFinite(payload.fragile_surcharge ?? existing.fragile_surcharge, "fragile_surcharge");
        const insurancePct = parseFinite(payload.insurance_percent ?? existing.insurance_percent, "insurance_percent");
        const maxDeclaredValue = parseFinite(payload.max_declared_value ?? existing.max_declared_value, "max_declared_value");
        const receiverPaysEnabled = payload.receiver_pays_enabled !== undefined ? Boolean(payload.receiver_pays_enabled) : existing.receiver_pays_enabled;
        const codFee = parseFinite(payload.cod_fee ?? existing.cod_fee, "cod_fee");
        const maxDeliveryAttempts = parseFinite(payload.max_delivery_attempts ?? existing.max_delivery_attempts, "max_delivery_attempts");
        const retryFee = parseFinite(payload.retry_fee ?? existing.retry_fee, "retry_fee");
        const rtsPct = parseFinite(payload.return_to_sender_fee_percent ?? existing.return_to_sender_fee_percent, "return_to_sender_fee_percent");
        const rtsMinFee = parseFinite(payload.return_to_sender_min_fee ?? existing.return_to_sender_min_fee, "return_to_sender_min_fee");
        const bidDiscountPct = parseFinite(payload.default_min_bid_below_percent ?? existing.default_min_bid_below_percent, "default_min_bid_below_percent");
        const nightEnabled = payload.night_surcharge_enabled !== undefined ? Boolean(payload.night_surcharge_enabled) : existing.night_surcharge_enabled;
        const nightStart = parseFinite(payload.night_start_hour ?? existing.night_start_hour, "night_start_hour");
        const nightEnd = parseFinite(payload.night_end_hour ?? existing.night_end_hour, "night_end_hour");

        if (!Number.isInteger(searchTimer) || searchTimer < 15) {
            throw createHttpError("search_timer_seconds must be an integer >= 15", 400);
        }
        if (!Number.isInteger(otpMaxAttempts) || otpMaxAttempts < 1 || otpMaxAttempts > 20) {
            throw createHttpError("otp_max_attempts must be an integer between 1 and 20", 400);
        }
        if (!Number.isInteger(otpLockoutMinutes) || otpLockoutMinutes < 1 || otpLockoutMinutes > 1440) {
            throw createHttpError("otp_lockout_minutes must be an integer between 1 and 1440", 400);
        }
        if (toDoorFee < 0 || toBuildingFee < 0 || fragileSurcharge < 0 || maxDeclaredValue < 0 || codFee < 0 || retryFee < 0 || rtsMinFee < 0) {
            throw createHttpError("Parcel fees and surcharges must be non-negative", 400);
        }
        if (insurancePct < 0 || insurancePct > 50 || bidDiscountPct < 0 || bidDiscountPct > 100 || rtsPct < 0 || rtsPct > 200) {
            throw createHttpError("Percentage values out of allowed range", 400);
        }
        if (!Number.isInteger(maxDeliveryAttempts) || maxDeliveryAttempts < 1 || maxDeliveryAttempts > 10) {
            throw createHttpError("max_delivery_attempts must be an integer between 1 and 10", 400);
        }
        if (!Number.isInteger(nightStart) || nightStart < 0 || nightStart > 23 || !Number.isInteger(nightEnd) || nightEnd < 0 || nightEnd > 23) {
            throw createHttpError("Night hours must be integers between 0 and 23", 400);
        }

        const weightTiers = normalizeWeightTiers(payload.weight_tiers !== undefined ? payload.weight_tiers : existing.weight_tiers);
        if (!weightTiers.some((t) => t.is_active)) {
            throw createHttpError("At least one weight tier must be active", 400);
        }

        const allowedVehicles = Array.isArray(payload.allowed_vehicle_codes)
            ? [...new Set(payload.allowed_vehicle_codes.map(normalizeVehicleCode).filter(Boolean))]
            : existing.allowed_vehicle_codes;

        const res = await db.query(
            `INSERT INTO parcel_settings (
                singleton_key, service_enabled, bidding_enabled, search_timer_seconds,
                pickup_otp_required, delivery_otp_required, pod_photo_required,
                otp_max_attempts, otp_lockout_minutes,
                to_door_fee, to_building_fee, fragile_surcharge, insurance_percent, max_declared_value,
                receiver_pays_enabled, cod_fee,
                max_delivery_attempts, retry_fee, return_to_sender_fee_percent, return_to_sender_min_fee,
                default_min_bid_below_percent, night_surcharge_enabled, night_start_hour, night_end_hour,
                allowed_vehicle_codes, weight_tiers, updated_at
             ) VALUES (
                'default', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24::jsonb, $25::jsonb, CURRENT_TIMESTAMP
             )
             ON CONFLICT (singleton_key) DO UPDATE SET
                service_enabled = EXCLUDED.service_enabled,
                bidding_enabled = EXCLUDED.bidding_enabled,
                search_timer_seconds = EXCLUDED.search_timer_seconds,
                pickup_otp_required = EXCLUDED.pickup_otp_required,
                delivery_otp_required = EXCLUDED.delivery_otp_required,
                pod_photo_required = EXCLUDED.pod_photo_required,
                otp_max_attempts = EXCLUDED.otp_max_attempts,
                otp_lockout_minutes = EXCLUDED.otp_lockout_minutes,
                to_door_fee = EXCLUDED.to_door_fee,
                to_building_fee = EXCLUDED.to_building_fee,
                fragile_surcharge = EXCLUDED.fragile_surcharge,
                insurance_percent = EXCLUDED.insurance_percent,
                max_declared_value = EXCLUDED.max_declared_value,
                receiver_pays_enabled = EXCLUDED.receiver_pays_enabled,
                cod_fee = EXCLUDED.cod_fee,
                max_delivery_attempts = EXCLUDED.max_delivery_attempts,
                retry_fee = EXCLUDED.retry_fee,
                return_to_sender_fee_percent = EXCLUDED.return_to_sender_fee_percent,
                return_to_sender_min_fee = EXCLUDED.return_to_sender_min_fee,
                default_min_bid_below_percent = EXCLUDED.default_min_bid_below_percent,
                night_surcharge_enabled = EXCLUDED.night_surcharge_enabled,
                night_start_hour = EXCLUDED.night_start_hour,
                night_end_hour = EXCLUDED.night_end_hour,
                allowed_vehicle_codes = EXCLUDED.allowed_vehicle_codes,
                weight_tiers = EXCLUDED.weight_tiers,
                updated_at = CURRENT_TIMESTAMP
             RETURNING *`,
            [
                serviceEnabled, biddingEnabled, searchTimer,
                pickupOtpRequired, deliveryOtpRequired, podPhotoRequired,
                otpMaxAttempts, otpLockoutMinutes,
                round2(toDoorFee), round2(toBuildingFee), round2(fragileSurcharge), round2(insurancePct), round2(maxDeclaredValue),
                receiverPaysEnabled, round2(codFee),
                maxDeliveryAttempts, round2(retryFee), round2(rtsPct), round2(rtsMinFee),
                round2(bidDiscountPct), nightEnabled, nightStart, nightEnd,
                JSON.stringify(allowedVehicles), JSON.stringify(weightTiers)
            ]
        );

        await ServiceModel.ensureDefaultServices().catch(() => {});
        const svcRow = await ServiceModel.updateService("svc-parcel", {
            status: serviceEnabled,
            bidStatus: biddingEnabled
        }).catch(() => null);

        return mapSettingsRow(res.rows[0], svcRow);
    },

    // --- Global Parcel Vehicle Fares ---
    async listVehicleFares() {
        const res = await db.query("SELECT * FROM parcel_vehicle_fares ORDER BY vehicle_type_code ASC");
        return res.rows.map(mapVehicleFareRow);
    },

    async findActiveVehicleFare(vehicleTypeCode, client = db) {
        const code = normalizeVehicleCode(vehicleTypeCode);
        if (!code) return null;
        const res = await client.query(
            "SELECT * FROM parcel_vehicle_fares WHERE LOWER(TRIM(vehicle_type_code)) = $1 AND is_active = TRUE LIMIT 1",
            [code]
        );
        return mapVehicleFareRow(res.rows[0]);
    },

    async findAnyVehicleFare(vehicleTypeCode, client = db) {
        const code = normalizeVehicleCode(vehicleTypeCode);
        if (!code) return null;
        const res = await client.query(
            "SELECT * FROM parcel_vehicle_fares WHERE LOWER(TRIM(vehicle_type_code)) = $1 LIMIT 1",
            [code]
        );
        return mapVehicleFareRow(res.rows[0]);
    },

    async upsertVehicleFare(vehicleTypeCode, payload = {}) {
        const code = normalizeVehicleCode(vehicleTypeCode || payload.vehicle_type_code);
        if (!code) throw createHttpError("vehicle_type_code is required", 400);

        const baseFare = parseFinite(payload.base_fare, "base_fare");
        const minDist = parseFinite(payload.min_distance_km, "min_distance_km");
        const minFare = parseFinite(payload.min_fare, "min_fare");
        const perKmRate = parseFinite(payload.per_km_rate, "per_km_rate");
        const perMinRate = parseFinite(payload.per_minute_rate ?? 0, "per_minute_rate");
        const nightFlat = parseFinite(payload.night_surcharge_flat ?? 0, "night_surcharge_flat");
        let maxWeightOverride = null;
        if (payload.max_weight_kg_override !== undefined && payload.max_weight_kg_override !== null && String(payload.max_weight_kg_override).trim() !== "") {
            maxWeightOverride = parseFinite(payload.max_weight_kg_override, "max_weight_kg_override");
            if (maxWeightOverride <= 0) {
                throw createHttpError("max_weight_kg_override must be greater than 0", 400);
            }
            maxWeightOverride = round2(maxWeightOverride);
        }

        if (baseFare < 0 || minDist < 0 || minFare < 0 || perKmRate < 0 || perMinRate < 0 || nightFlat < 0) {
            throw createHttpError("Parcel fare rates and distances must be non-negative", 400);
        }
        const isActive = payload.is_active !== false;

        const res = await db.query(
            `INSERT INTO parcel_vehicle_fares (
                vehicle_type_code, base_fare, min_distance_km, min_fare,
                per_km_rate, per_minute_rate, night_surcharge_flat, max_weight_kg_override, is_active, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP)
             ON CONFLICT (vehicle_type_code) DO UPDATE SET
                base_fare = EXCLUDED.base_fare,
                min_distance_km = EXCLUDED.min_distance_km,
                min_fare = EXCLUDED.min_fare,
                per_km_rate = EXCLUDED.per_km_rate,
                per_minute_rate = EXCLUDED.per_minute_rate,
                night_surcharge_flat = EXCLUDED.night_surcharge_flat,
                max_weight_kg_override = EXCLUDED.max_weight_kg_override,
                is_active = EXCLUDED.is_active,
                updated_at = CURRENT_TIMESTAMP
             RETURNING *`,
            [code, round2(baseFare), round2(minDist), round2(minFare), round2(perKmRate), round2(perMinRate), round2(nightFlat), maxWeightOverride, isActive]
        );
        return mapVehicleFareRow(res.rows[0]);
    },

    async deleteVehicleFare(vehicleTypeCode) {
        const code = normalizeVehicleCode(vehicleTypeCode);
        if (!code) throw createHttpError("vehicle_type_code is required", 400);
        const res = await db.query(
            "DELETE FROM parcel_vehicle_fares WHERE LOWER(TRIM(vehicle_type_code)) = $1 RETURNING id",
            [code]
        );
        if (!res.rows[0]) throw createHttpError("Parcel vehicle fare rule not found", 404);
        return true;
    },

    // --- Parcel Zone Fare Overrides (dedicated parcel_zone_fares, never touching Cab zone_fare_configs) ---
    async listZoneFares() {
        const res = await db.query(
            `SELECT pzf.*, oz.name AS zone_name, oz.city AS zone_city
             FROM parcel_zone_fares pzf
             JOIN operational_zones oz ON oz.id = pzf.zone_id
             ORDER BY oz.city ASC, oz.name ASC, pzf.vehicle_type_code ASC`
        );
        return res.rows.map(mapZoneFareRow);
    },

    async findZoneFareOverride(zoneId, vehicleTypeCode, client = db) {
        if (!isValidUuid(zoneId)) return null;
        const code = normalizeVehicleCode(vehicleTypeCode);
        if (!code) return null;
        const res = await client.query(
            `SELECT * FROM parcel_zone_fares
             WHERE zone_id = $1 AND LOWER(TRIM(vehicle_type_code)) = $2 AND is_active = TRUE
             LIMIT 1`,
            [normalizeUuid(zoneId), code]
        );
        return mapZoneFareRow(res.rows[0]);
    },

    async upsertZoneFare(payload = {}) {
        const zoneId = normalizeUuid(payload.zone_id);
        if (!isValidUuid(zoneId)) throw createHttpError("Valid zone_id UUID is required", 400);

        const zoneRes = await db.query("SELECT id, name, city FROM operational_zones WHERE id = $1 LIMIT 1", [zoneId]);
        const zone = zoneRes.rows[0];
        if (!zone) throw createHttpError("Operational zone not found", 404);

        const code = normalizeVehicleCode(payload.vehicle_type_code);
        if (!code) throw createHttpError("vehicle_type_code is required", 400);

        const baseFare = parseFinite(payload.base_fare ?? 0, "base_fare");
        const minDist = parseFinite(payload.min_distance_km, "min_distance_km");
        const minFare = parseFinite(payload.min_fare, "min_fare");
        const perKmRate = parseFinite(payload.per_km_rate, "per_km_rate");
        const perMinRate = parseFinite(payload.per_minute_rate ?? 0, "per_minute_rate");
        const nightFlat = parseFinite(payload.night_surcharge_flat ?? 0, "night_surcharge_flat");
        if (baseFare < 0 || minDist < 0 || minFare < 0 || perKmRate < 0 || perMinRate < 0 || nightFlat < 0) {
            throw createHttpError("Zone fare values must be non-negative", 400);
        }
        const isActive = payload.is_active !== false;

        const res = await db.query(
            `INSERT INTO parcel_zone_fares (
                zone_id, vehicle_type_code, base_fare, min_distance_km, min_fare,
                per_km_rate, per_minute_rate, night_surcharge_flat, is_active, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP)
             ON CONFLICT (zone_id, vehicle_type_code) DO UPDATE SET
                base_fare = EXCLUDED.base_fare,
                min_distance_km = EXCLUDED.min_distance_km,
                min_fare = EXCLUDED.min_fare,
                per_km_rate = EXCLUDED.per_km_rate,
                per_minute_rate = EXCLUDED.per_minute_rate,
                night_surcharge_flat = EXCLUDED.night_surcharge_flat,
                is_active = EXCLUDED.is_active,
                updated_at = CURRENT_TIMESTAMP
             RETURNING *`,
            [zoneId, code, round2(baseFare), round2(minDist), round2(minFare), round2(perKmRate), round2(perMinRate), round2(nightFlat), isActive]
        );
        return {
            ...mapZoneFareRow(res.rows[0]),
            zone_name: zone.name,
            zone_city: zone.city
        };
    },

    async deleteZoneFare(id) {
        if (!isValidUuid(id)) throw createHttpError("Valid parcel zone fare UUID is required", 400);
        const res = await db.query("DELETE FROM parcel_zone_fares WHERE id = $1 RETURNING id", [normalizeUuid(id)]);
        if (!res.rows[0]) throw createHttpError("Parcel zone fare override not found", 404);
        return true;
    },

    // --- Parcel Booking Details & Lifecycle ---
    async saveParcelBookingDetails(rideId, details, client = db) {
        const res = await client.query(
            `INSERT INTO parcel_booking_details (
                ride_id, sender_name, sender_phone_masked, receiver_name, receiver_phone_masked,
                delivery_mode, weight_tier, item_category, confirmation_pin, receiver_pays,
                weight_kg, dimensions_cm, parcel_description, is_fragile, declared_value,
                insurance_requested, delivery_instructions, zone_id, zone_name, pricing_source,
                recommended_fare, min_allowed_fare, fare_breakdown,
                payment_responsibility, cod_amount,
                pickup_otp_required, delivery_otp_required, pod_required,
                delivery_status, max_delivery_attempts, updated_at
             ) VALUES (
                $1, $2, $3, $4, $5,
                $6, $7, $8, $9, $10,
                $11, $12, $13, $14, $15,
                $16, $17, $18, $19, $20,
                $21, $22, $23::jsonb,
                $24, $25,
                $26, $27, $28,
                'pending_pickup', $29, CURRENT_TIMESTAMP
             ) RETURNING *`,
            [
                normalizeUuid(rideId),
                details.sender_name,
                details.sender_phone_masked,
                details.receiver_name,
                details.receiver_phone_masked,
                details.delivery_mode,
                details.weight_tier,
                details.item_category,
                details.confirmation_pin,
                Boolean(details.receiver_pays),
                details.weight_kg ?? null,
                details.dimensions_cm ?? null,
                details.parcel_description ?? null,
                Boolean(details.is_fragile),
                round2(details.declared_value || 0),
                Boolean(details.insurance_requested),
                details.delivery_instructions ?? null,
                details.zone_id || null,
                details.zone_name || null,
                details.pricing_source || "vehicle_default",
                details.recommended_fare != null ? round2(details.recommended_fare) : null,
                details.min_allowed_fare != null ? round2(details.min_allowed_fare) : null,
                details.fare_breakdown ? JSON.stringify(details.fare_breakdown) : null,
                details.payment_responsibility || (details.receiver_pays ? "receiver" : "sender"),
                round2(details.cod_amount || 0),
                Boolean(details.pickup_otp_required),
                details.delivery_otp_required !== false,
                Boolean(details.pod_required),
                parseInt(details.max_delivery_attempts, 10) || 2
            ]
        );
        return res.rows[0];
    },

    async getParcelDetails(rideId, client = db) {
        if (!isValidUuid(rideId)) return null;
        const res = await client.query("SELECT * FROM parcel_booking_details WHERE ride_id = $1 LIMIT 1", [normalizeUuid(rideId)]);
        return res.rows[0] || null;
    },

    async getParcelDetailsByRideIds(rideIds = [], client = db) {
        const cleanIds = [...new Set((rideIds || []).filter(isValidUuid).map(normalizeUuid))];
        if (cleanIds.length === 0) return {};
        const res = await client.query(
            "SELECT * FROM parcel_booking_details WHERE ride_id = ANY($1::uuid[])",
            [cleanIds]
        );
        const map = {};
        for (const row of res.rows) {
            map[row.ride_id] = row;
        }
        return map;
    },

    // Pickup stage: startParcelTrip (only verifies pickup OTP if pickup_otp_required is true; never verifies delivery PIN!)
    async startParcelTrip(rideId, driverUserId, otpInput = null) {
        const normalizedRideId = normalizeUuid(rideId);
        const normalizedDriverId = normalizeUuid(driverUserId);
        const settings = await this.getSettings();
        const maxAttempts = Number(settings.otp_max_attempts || 5);
        const lockoutMinutes = Number(settings.otp_lockout_minutes || 15);

        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            const rideRes = await client.query("SELECT * FROM rides WHERE id = $1 FOR UPDATE", [normalizedRideId]);
            const ride = rideRes.rows[0];
            if (!ride) throw createHttpError("Ride not found", 404);
            if (normalizeUuid(ride.driver_user_id) !== normalizedDriverId) {
                throw createHttpError("Unauthorized driver", 403);
            }
            if (ride.status !== "arrived") {
                throw createHttpError("Cannot start trip before marking arrival", 400);
            }

            const parcelRes = await client.query(
                "SELECT * FROM parcel_booking_details WHERE ride_id = $1 FOR UPDATE",
                [normalizedRideId]
            );
            const parcel = parcelRes.rows[0];
            if (!parcel) throw createHttpError("Parcel booking details not found", 404);

            if (parcel.pickup_otp_required) {
                if (parcel.pickup_otp_locked_until && new Date(parcel.pickup_otp_locked_until).getTime() > Date.now()) {
                    throw createHttpError("Too many invalid Pickup OTP attempts. Please try again later.", 429);
                }
                const cleanOtp = String(otpInput || "").trim();
                if (!cleanOtp) {
                    throw createHttpError("Pickup OTP from sender is required to start Parcel delivery", 400);
                }
                if (ride.ride_start_otp && ride.ride_start_otp !== cleanOtp) {
                    const nextFail = Number(parcel.pickup_otp_failed_attempts || 0) + 1;
                    const lockUntil = nextFail >= maxAttempts
                        ? new Date(Date.now() + lockoutMinutes * 60000).toISOString()
                        : null;
                    await client.query(
                        `UPDATE parcel_booking_details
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

            const updatedRideRes = await client.query(
                `UPDATE rides
                 SET status = 'ongoing', started_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                 RETURNING *`,
                [normalizedRideId]
            );
            const updatedParcelRes = await client.query(
                `UPDATE parcel_booking_details
                 SET delivery_status = 'in_transit',
                     pickup_verified_at = CURRENT_TIMESTAMP,
                     pickup_otp_failed_attempts = 0,
                     pickup_otp_locked_until = NULL,
                     delivery_attempt_count = GREATEST(delivery_attempt_count, 1),
                     cod_amount = CASE WHEN receiver_pays THEN COALESCE(NULLIF(cod_amount, 0), $2) ELSE 0.00 END,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE ride_id = $1
                 RETURNING *`,
                [normalizedRideId, Number(ride.agreed_fare ?? ride.passenger_proposed_fare ?? 0)]
            );

            await client.query("COMMIT");
            return {
                ride: updatedRideRes.rows[0],
                parcel: updatedParcelRes.rows[0]
            };
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    },

    // Delivery completion stage: verifies delivery PIN, POD photo, recipient confirmation, and COD collection
    async completeParcelDelivery(rideId, driverUserId, {
        delivery_otp = null,
        proof_of_delivery_photo = null,
        recipient_confirmed_name = null,
        recipient_relationship = null,
        delivery_notes = null,
        pod_latitude = null,
        pod_longitude = null,
        cod_collected = null,
        cod_collected_amount = null,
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

            const parcelRes = await client.query(
                "SELECT * FROM parcel_booking_details WHERE ride_id = $1 FOR UPDATE",
                [normalizedRideId]
            );
            const parcel = parcelRes.rows[0];
            if (!parcel) {
                throw createHttpError("Parcel booking details not found", 404);
            }
            if (parcel.delivery_status === "returning_to_sender" || parcel.delivery_status === "returned_to_sender") {
                throw createHttpError("Parcel is in Return-to-Sender flow; use complete-return endpoint", 400);
            }

            // 1. Verify Delivery Handover PIN (confirmation_pin) with lockout
            if (parcel.delivery_otp_required !== false) {
                if (parcel.delivery_otp_locked_until && new Date(parcel.delivery_otp_locked_until).getTime() > Date.now()) {
                    throw createHttpError("Too many invalid Delivery PIN attempts. Please try again later.", 429);
                }
                const cleanPin = String(delivery_otp || "").trim();
                if (!cleanPin) {
                    throw createHttpError("Delivery handover PIN (delivery_otp) is required to complete Parcel delivery", 400);
                }
                if (parcel.confirmation_pin && parcel.confirmation_pin !== cleanPin) {
                    const nextFail = Number(parcel.delivery_otp_failed_attempts || 0) + 1;
                    const lockUntil = nextFail >= maxAttempts
                        ? new Date(Date.now() + lockoutMinutes * 60000).toISOString()
                        : null;
                    await client.query(
                        `UPDATE parcel_booking_details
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

            // 2. Verify Proof of Delivery photo if required
            const cleanPodUrl = proof_of_delivery_photo ? String(proof_of_delivery_photo).trim() : null;
            if (parcel.pod_required && !cleanPodUrl && !parcel.proof_of_delivery_photo) {
                throw createHttpError("Proof-of-delivery photo URL is required to complete Parcel delivery", 400);
            }

            const cleanRecipient = recipient_confirmed_name
                ? String(recipient_confirmed_name).trim().slice(0, 100)
                : parcel.receiver_name;
            const cleanRel = recipient_relationship
                ? String(recipient_relationship).trim().slice(0, 50)
                : null;
            const cleanNotes = delivery_notes ? String(delivery_notes).trim().slice(0, 500) : null;

            const expectedFare = round2(ride.agreed_fare ?? ride.passenger_proposed_fare ?? 0);
            let isCodCollected = Boolean(parcel.cod_collected);
            let codAmountFinal = round2(parcel.cod_collected_amount || 0);
            let nextPaymentStatus = ride.payment_status || "pending";

            if (parcel.receiver_pays) {
                const codFlag = cod_collected === undefined ? true : Boolean(cod_collected);
                if (!codFlag) {
                    throw createHttpError("Cash on Delivery payment must be collected from the receiver to complete delivery", 400);
                }
                const collectedVal = cod_collected_amount != null && cod_collected_amount !== ""
                    ? Number(cod_collected_amount)
                    : expectedFare;
                if (!Number.isFinite(collectedVal) || collectedVal < expectedFare) {
                    throw createHttpError(`Collected COD amount must be at least Rs ${expectedFare}`, 400);
                }
                isCodCollected = true;
                codAmountFinal = round2(collectedVal);
                nextPaymentStatus = "paid";
            } else if (ride.payment_method === "cash") {
                nextPaymentStatus = "paid";
            }

            const updatedParcelRes = await client.query(
                `UPDATE parcel_booking_details
                 SET proof_of_delivery_photo = COALESCE($2, proof_of_delivery_photo),
                     pod_uploaded_at = CASE WHEN $2 IS NOT NULL THEN CURRENT_TIMESTAMP ELSE pod_uploaded_at END,
                     pod_latitude = COALESCE($3, pod_latitude),
                     pod_longitude = COALESCE($4, pod_longitude),
                     recipient_confirmed_name = $5,
                     recipient_relationship = COALESCE($6, recipient_relationship),
                     delivery_notes = COALESCE($7, delivery_notes),
                     delivery_verified_at = CURRENT_TIMESTAMP,
                     delivery_otp_failed_attempts = 0,
                     delivery_otp_locked_until = NULL,
                     delivery_status = 'delivered',
                     cod_amount = CASE WHEN receiver_pays THEN $8 ELSE cod_amount END,
                     cod_collected = $9,
                     cod_collected_amount = $10,
                     cod_collected_at = CASE WHEN $9 THEN COALESCE(cod_collected_at, CURRENT_TIMESTAMP) ELSE cod_collected_at END,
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
                    expectedFare,
                    isCodCollected,
                    codAmountFinal
                ]
            );

            // Serialize with OfferModel driver lock for subscription consumption
            await client.query(
                "SELECT pg_advisory_xact_lock(hashtext('driver_booking:' || $1::text))",
                [normalizedDriverId]
            );

            const updatedRideRes = await client.query(
                `UPDATE rides
                 SET status = 'completed',
                     actual_distance_km = COALESCE($3, actual_distance_km, estimated_distance_km),
                     actual_duration_mins = COALESCE($4, actual_duration_mins, estimated_duration_mins),
                     payment_status = $5,
                     completed_at = CURRENT_TIMESTAMP,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1 AND driver_user_id = $2 AND status = 'ongoing'
                 RETURNING *`,
                [normalizedRideId, normalizedDriverId, actual_distance_km, actual_duration_mins, nextPaymentStatus]
            );

            try {
                await paymentDb.consumeRideSubscriptionBooking({
                    driverUserId: normalizedDriverId,
                    rideId: normalizedRideId
                });
            } catch (consumeErr) {
                console.warn(`Immediate subscription booking consumption deferred for ride ${normalizedRideId}:`, consumeErr.message);
            }

            await client.query("COMMIT");
            return {
                ride: updatedRideRes.rows[0],
                parcel: updatedParcelRes.rows[0]
            };
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    },

    async markDeliveryFailed(rideId, driverUserId, { reason, schedule_retry = false, next_retry_at = null } = {}) {
        const normalizedRideId = normalizeUuid(rideId);
        const normalizedDriverId = normalizeUuid(driverUserId);
        const cleanReason = String(reason || "").trim();
        if (cleanReason.length < 3) {
            throw createHttpError("A failure reason (minimum 3 characters) is required", 400);
        }

        let parsedNextRetry = null;
        if (next_retry_at) {
            const dt = new Date(next_retry_at);
            if (Number.isNaN(dt.getTime()) || dt.getTime() <= Date.now()) {
                throw createHttpError("next_retry_at must be a valid future ISO-8601 timestamp", 400);
            }
            parsedNextRetry = dt.toISOString();
        }

        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");
            const rideRes = await client.query("SELECT * FROM rides WHERE id = $1 FOR UPDATE", [normalizedRideId]);
            const ride = rideRes.rows[0];
            if (!ride) throw createHttpError("Ride not found", 404);
            if (ride.service_type !== "parcel") throw createHttpError("Only Parcel bookings support delivery failure tracking", 400);
            if (normalizeUuid(ride.driver_user_id) !== normalizedDriverId) {
                throw createHttpError("Only the assigned courier can mark delivery failed", 403);
            }
            if (!["ongoing", "on_hold"].includes(ride.status)) {
                throw createHttpError(`Cannot mark delivery failed when ride status is '${ride.status}'`, 400);
            }

            const parcelRes = await client.query(
                "SELECT * FROM parcel_booking_details WHERE ride_id = $1 FOR UPDATE",
                [normalizedRideId]
            );
            const parcel = parcelRes.rows[0];
            if (!parcel) throw createHttpError("Parcel details not found", 404);
            if (["delivered", "returned_to_sender", "returning_to_sender"].includes(parcel.delivery_status)) {
                throw createHttpError(`Cannot mark failed when delivery status is '${parcel.delivery_status}'`, 409);
            }

            const currentAttempts = Math.max(1, Number(parcel.delivery_attempt_count || 1));
            const maxAttempts = Number(parcel.max_delivery_attempts || 2);
            const canRetry = Boolean(schedule_retry) && currentAttempts < maxAttempts;
            const nextDeliveryStatus = canRetry ? "retry_scheduled" : "delivery_failed";

            const updatedRide = await client.query(
                `UPDATE rides SET status = 'on_hold', updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *`,
                [normalizedRideId]
            );
            const updatedParcel = await client.query(
                `UPDATE parcel_booking_details
                 SET delivery_status = $2,
                     delivery_attempt_count = $3,
                     failed_reason = $4,
                     failed_at = CURRENT_TIMESTAMP,
                     next_retry_at = $5,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE ride_id = $1
                 RETURNING *`,
                [normalizedRideId, nextDeliveryStatus, currentAttempts, cleanReason, canRetry ? (parsedNextRetry || new Date(Date.now() + 3600000).toISOString()) : null]
            );

            await client.query("COMMIT");
            return { ride: updatedRide.rows[0], parcel: updatedParcel.rows[0] };
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    },

    async retryDelivery(rideId, actorUserId) {
        const normalizedRideId = normalizeUuid(rideId);
        const normalizedActorId = normalizeUuid(actorUserId);
        const settings = await this.getSettings();
        const retryFee = round2(settings.retry_fee || 0);

        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");
            const rideRes = await client.query("SELECT * FROM rides WHERE id = $1 FOR UPDATE", [normalizedRideId]);
            const ride = rideRes.rows[0];
            if (!ride) throw createHttpError("Ride not found", 404);
            if (ride.service_type !== "parcel") throw createHttpError("Only Parcel bookings support delivery retry", 400);

            const isDriver = Boolean(ride.driver_user_id) && normalizeUuid(ride.driver_user_id) === normalizedActorId;
            const isPassenger = normalizeUuid(ride.passenger_user_id) === normalizedActorId;
            if (!isDriver && !isPassenger) {
                throw createHttpError("Only the assigned courier or sender can initiate redelivery", 403);
            }
            if (ride.status !== "on_hold") {
                throw createHttpError("Parcel must be in 'on_hold' status after a failed delivery to retry", 400);
            }

            const parcelRes = await client.query(
                "SELECT * FROM parcel_booking_details WHERE ride_id = $1 FOR UPDATE",
                [normalizedRideId]
            );
            const parcel = parcelRes.rows[0];
            if (!parcel) throw createHttpError("Parcel details not found", 404);
            if (!["delivery_failed", "retry_scheduled"].includes(parcel.delivery_status)) {
                throw createHttpError(`Cannot retry when delivery status is '${parcel.delivery_status}'`, 409);
            }

            const attempts = Number(parcel.delivery_attempt_count || 1);
            const maxAttempts = Number(parcel.max_delivery_attempts || 2);
            if (attempts >= maxAttempts) {
                throw createHttpError(`Maximum delivery attempts (${maxAttempts}) reached; initiate Return-to-Sender`, 409);
            }

            const baseFare = round2(ride.agreed_fare ?? ride.passenger_proposed_fare ?? 0);
            const nextAgreedFare = round2(baseFare + retryFee);

            const updatedRide = await client.query(
                `UPDATE rides
                 SET status = 'ongoing',
                     agreed_fare = $2,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                 RETURNING *`,
                [normalizedRideId, nextAgreedFare]
            );
            const updatedParcel = await client.query(
                `UPDATE parcel_booking_details
                 SET delivery_status = 'in_transit',
                     delivery_attempt_count = $2,
                     cod_amount = CASE WHEN receiver_pays THEN $3 ELSE cod_amount END,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE ride_id = $1
                 RETURNING *`,
                [normalizedRideId, attempts + 1, nextAgreedFare]
            );

            await client.query("COMMIT");
            return { ride: updatedRide.rows[0], parcel: updatedParcel.rows[0], retry_fee_added: retryFee };
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    },

    async initiateReturnToSender(rideId, actorUserId, { reason = null } = {}) {
        const normalizedRideId = normalizeUuid(rideId);
        const normalizedActorId = normalizeUuid(actorUserId);
        const settings = await this.getSettings();

        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");
            const rideRes = await client.query("SELECT * FROM rides WHERE id = $1 FOR UPDATE", [normalizedRideId]);
            const ride = rideRes.rows[0];
            if (!ride) throw createHttpError("Ride not found", 404);
            if (ride.service_type !== "parcel") throw createHttpError("Only Parcel bookings support Return-to-Sender", 400);

            const isDriver = Boolean(ride.driver_user_id) && normalizeUuid(ride.driver_user_id) === normalizedActorId;
            const isPassenger = normalizeUuid(ride.passenger_user_id) === normalizedActorId;
            if (!isDriver && !isPassenger) {
                throw createHttpError("Only the assigned courier or sender can initiate Return-to-Sender", 403);
            }
            if (!["ongoing", "on_hold"].includes(ride.status)) {
                throw createHttpError("Return-to-Sender can only be initiated on an in-transit or failed Parcel delivery", 400);
            }

            const parcelRes = await client.query(
                "SELECT * FROM parcel_booking_details WHERE ride_id = $1 FOR UPDATE",
                [normalizedRideId]
            );
            const parcel = parcelRes.rows[0];
            if (!parcel) throw createHttpError("Parcel details not found", 404);
            if (["delivered", "returning_to_sender", "returned_to_sender"].includes(parcel.delivery_status)) {
                throw createHttpError(`Return-to-Sender cannot be initiated from '${parcel.delivery_status}'`, 409);
            }

            const originalFare = round2(ride.agreed_fare ?? ride.passenger_proposed_fare ?? 0);
            const pctFee = round2((originalFare * Number(settings.return_to_sender_fee_percent || 50)) / 100);
            const returnFare = round2(Math.max(Number(settings.return_to_sender_min_fee || 0), pctFee));
            const returnOtp = generateParcelPIN();
            const totalFareWithReturn = round2(originalFare + returnFare);

            const updatedRide = await client.query(
                `UPDATE rides
                 SET status = 'ongoing',
                     agreed_fare = $2,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                 RETURNING *`,
                [normalizedRideId, totalFareWithReturn]
            );
            const updatedParcel = await client.query(
                `UPDATE parcel_booking_details
                 SET delivery_status = 'returning_to_sender',
                     failed_reason = COALESCE($2, failed_reason),
                     return_initiated_at = CURRENT_TIMESTAMP,
                     return_fare = $3,
                     return_otp = $4,
                     return_otp_failed_attempts = 0,
                     return_otp_locked_until = NULL,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE ride_id = $1
                 RETURNING *`,
                [normalizedRideId, reason ? String(reason).trim().slice(0, 500) : null, returnFare, returnOtp]
            );

            await client.query("COMMIT");
            return { ride: updatedRide.rows[0], parcel: updatedParcel.rows[0], return_fare: returnFare };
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
            if (!ride) throw createHttpError("Ride not found or unauthorized driver", 404);
            if (ride.service_type !== "parcel") throw createHttpError("Only Parcel bookings support Return-to-Sender", 400);
            if (ride.status !== "ongoing") throw createHttpError("Parcel must be ongoing for Return-to-Sender completion", 400);

            const parcelRes = await client.query(
                "SELECT * FROM parcel_booking_details WHERE ride_id = $1 FOR UPDATE",
                [normalizedRideId]
            );
            const parcel = parcelRes.rows[0];
            if (!parcel || parcel.delivery_status !== "returning_to_sender") {
                throw createHttpError("Parcel is not currently returning to sender", 409);
            }

            if (parcel.return_otp_locked_until && new Date(parcel.return_otp_locked_until).getTime() > Date.now()) {
                throw createHttpError("Too many invalid Return OTP attempts. Please try again later.", 429);
            }

            const cleanOtp = String(return_otp || "").trim();
            if (!cleanOtp) {
                throw createHttpError("Sender return_otp is required to complete Return-to-Sender", 400);
            }
            if (parcel.return_otp && parcel.return_otp !== cleanOtp) {
                const nextFail = Number(parcel.return_otp_failed_attempts || 0) + 1;
                const lockUntil = nextFail >= maxAttempts
                    ? new Date(Date.now() + lockoutMinutes * 60000).toISOString()
                    : null;
                await client.query(
                    `UPDATE parcel_booking_details
                     SET return_otp_failed_attempts = $2,
                         return_otp_locked_until = $3,
                         updated_at = CURRENT_TIMESTAMP
                     WHERE ride_id = $1`,
                    [normalizedRideId, nextFail, lockUntil]
                );
                await client.query("COMMIT");
                if (lockUntil) {
                    throw createHttpError(`Too many invalid Return OTP attempts. Locked for ${lockoutMinutes} minutes.`, 429);
                }
                throw createHttpError(`Invalid Return OTP (${maxAttempts - nextFail} attempts remaining)`, 400);
            }

            const cleanPodUrl = proof_of_delivery_photo ? String(proof_of_delivery_photo).trim() : null;
            if (parcel.pod_required && !cleanPodUrl && !parcel.proof_of_delivery_photo) {
                throw createHttpError("Proof-of-delivery photo URL is required for return handover", 400);
            }

            await client.query(
                "SELECT pg_advisory_xact_lock(hashtext('driver_booking:' || $1::text))",
                [normalizedDriverId]
            );

            const updatedParcel = await client.query(
                `UPDATE parcel_booking_details
                 SET delivery_status = 'returned_to_sender',
                     return_completed_at = CURRENT_TIMESTAMP,
                     return_confirmed_to = $2,
                     proof_of_delivery_photo = COALESCE($3, proof_of_delivery_photo),
                     pod_uploaded_at = CASE WHEN $3 IS NOT NULL THEN CURRENT_TIMESTAMP ELSE pod_uploaded_at END,
                     delivery_notes = COALESCE($4, delivery_notes),
                     return_otp_failed_attempts = 0,
                     return_otp_locked_until = NULL,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE ride_id = $1
                 RETURNING *`,
                [
                    normalizedRideId,
                    return_confirmed_to ? String(return_confirmed_to).trim().slice(0, 100) : parcel.sender_name,
                    cleanPodUrl,
                    delivery_notes ? String(delivery_notes).trim().slice(0, 500) : null
                ]
            );

            const nextPaymentStatus = ride.payment_method === "cash" ? "paid" : (ride.payment_status || "pending");
            const updatedRide = await client.query(
                `UPDATE rides
                 SET status = 'completed',
                     payment_status = $2,
                     completed_at = CURRENT_TIMESTAMP,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                 RETURNING *`,
                [normalizedRideId, nextPaymentStatus]
            );

            await client.query("COMMIT");
            return { ride: updatedRide.rows[0], parcel: updatedParcel.rows[0] };
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    }
};

module.exports = ParcelModel;
