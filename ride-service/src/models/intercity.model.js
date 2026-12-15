const db = require("../config/db");
const { createHttpError, isValidUuid, normalizeUuid } = require("../utils/validation");
const {
    TOLL_MODES,
    CORRIDOR_TOLL_MODES,
    SHARED_PRICING_MODES,
    haversineKm,
    normalizeCityName,
    normalizeVehicleCode
} = require("../services/intercityPricing.service");

const DEFAULT_SETTINGS = {
    fallback_enabled: true,
    fallback_base_fare: 0,
    fallback_per_km_rate: 0,
    fallback_min_fare: 0,
    fallback_min_distance_km: 0,
    vehicle_rates: [],
    personal_enabled: true,
    personal_multiplier: 1,
    shared_enabled: true,
    shared_pricing_mode: "split_total_by_capacity",
    shared_per_seat_rate: 0,
    shared_seat_percentage: 30,
    shared_min_seats_per_booking: 1,
    shared_max_seats_per_booking: 4,
    shared_use_vehicle_seating_capacity: true,
    motorway_toll_enabled: true,
    default_toll_mode: "included_in_fare",
    separate_toll_amount: 0,
    corridor_default_toll_amount: 0,
    toll_disclosure_note: "Motorway & toll handling is shown separately in the fare breakdown."
};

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

function mapSettingsRow(row) {
    if (!row) return { ...DEFAULT_SETTINGS };
    return {
        id: row.id,
        fallback_enabled: row.fallback_enabled !== false,
        fallback_base_fare: Number(row.fallback_base_fare || 0),
        fallback_per_km_rate: Number(row.fallback_per_km_rate || 0),
        fallback_min_fare: Number(row.fallback_min_fare || 0),
        fallback_min_distance_km: Number(row.fallback_min_distance_km || 0),
        vehicle_rates: Array.isArray(row.vehicle_rates) ? row.vehicle_rates : [],
        personal_enabled: row.personal_enabled !== false,
        personal_multiplier: Number(row.personal_multiplier || 1),
        shared_enabled: row.shared_enabled !== false,
        shared_pricing_mode: row.shared_pricing_mode || "split_total_by_capacity",
        shared_per_seat_rate: Number(row.shared_per_seat_rate || 0),
        shared_seat_percentage: Number(row.shared_seat_percentage || 30),
        shared_min_seats_per_booking: Number(row.shared_min_seats_per_booking || 1),
        shared_max_seats_per_booking: Number(row.shared_max_seats_per_booking || 4),
        shared_use_vehicle_seating_capacity: row.shared_use_vehicle_seating_capacity !== false,
        motorway_toll_enabled: row.motorway_toll_enabled !== false,
        default_toll_mode: row.default_toll_mode || "included_in_fare",
        separate_toll_amount: Number(row.separate_toll_amount || 0),
        corridor_default_toll_amount: Number(row.corridor_default_toll_amount || 0),
        toll_disclosure_note: row.toll_disclosure_note || DEFAULT_SETTINGS.toll_disclosure_note,
        updated_at: row.updated_at || null
    };
}

function mapCityRow(row) {
    if (!row) return null;
    return {
        ...row,
        latitude: Number(row.latitude),
        longitude: Number(row.longitude),
        is_active: Boolean(row.is_active)
    };
}

function mapCorridorRow(row) {
    if (!row) return null;
    return {
        ...row,
        base_fare: Number(row.base_fare),
        included_distance_km: Number(row.included_distance_km),
        extra_per_km_rate: Number(row.extra_per_km_rate),
        toll_amount: Number(row.toll_amount || 0),
        is_active: Boolean(row.is_active)
    };
}

let ensured = false;

const IntercityModel = {
    async ensureTables() {
        if (ensured) return;
        await db.query(`ALTER TABLE rides ADD COLUMN IF NOT EXISTS scheduled_pickup_at TIMESTAMP WITH TIME ZONE`);
        await db.query(`ALTER TABLE rides ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(120)`);
        await db.query(`CREATE INDEX IF NOT EXISTS idx_rides_scheduled_pickup ON rides(scheduled_pickup_at) WHERE scheduled_pickup_at IS NOT NULL`);
        await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_rides_passenger_idempotency ON rides(passenger_user_id, idempotency_key) WHERE idempotency_key IS NOT NULL`);

        await db.query(`CREATE TABLE IF NOT EXISTS intercity_cities (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            name VARCHAR(100) NOT NULL,
            latitude NUMERIC(10, 6) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
            longitude NUMERIC(10, 6) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
            is_active BOOLEAN NOT NULL DEFAULT TRUE,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        )`);
        await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_intercity_cities_norm_name ON intercity_cities (LOWER(TRIM(REGEXP_REPLACE(name, '\\s+', ' ', 'g'))))`);

        await db.query(`CREATE TABLE IF NOT EXISTS intercity_corridors (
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
            CONSTRAINT chk_intercity_corridor_distinct CHECK (origin_city_id <> destination_city_id)
        )`);
        await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_intercity_active_corridor ON intercity_corridors (origin_city_id, destination_city_id, COALESCE(LOWER(TRIM(vehicle_type_code)), '')) WHERE is_active = TRUE`);

        await db.query(`CREATE TABLE IF NOT EXISTS intercity_settings (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            singleton_key VARCHAR(20) UNIQUE NOT NULL DEFAULT 'default',
            fallback_enabled BOOLEAN NOT NULL DEFAULT TRUE,
            fallback_base_fare NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
            fallback_per_km_rate NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
            fallback_min_fare NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
            fallback_min_distance_km NUMERIC(8, 2) NOT NULL DEFAULT 0.00,
            vehicle_rates JSONB NOT NULL DEFAULT '[]'::jsonb,
            personal_enabled BOOLEAN NOT NULL DEFAULT TRUE,
            personal_multiplier NUMERIC(6, 2) NOT NULL DEFAULT 1.00,
            shared_enabled BOOLEAN NOT NULL DEFAULT TRUE,
            shared_pricing_mode VARCHAR(40) NOT NULL DEFAULT 'split_total_by_capacity',
            shared_per_seat_rate NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
            shared_seat_percentage NUMERIC(5, 2) NOT NULL DEFAULT 30.00,
            shared_min_seats_per_booking INT NOT NULL DEFAULT 1,
            shared_max_seats_per_booking INT NOT NULL DEFAULT 4,
            shared_use_vehicle_seating_capacity BOOLEAN NOT NULL DEFAULT TRUE,
            motorway_toll_enabled BOOLEAN NOT NULL DEFAULT TRUE,
            default_toll_mode VARCHAR(30) NOT NULL DEFAULT 'included_in_fare',
            separate_toll_amount NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
            corridor_default_toll_amount NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
            toll_disclosure_note TEXT DEFAULT 'Motorway & toll handling is shown separately in the fare breakdown.',
            updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        )`);

        await db.query(`CREATE TABLE IF NOT EXISTS intercity_shared_pools (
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
            CONSTRAINT uq_intercity_shared_pool UNIQUE (origin_city_id, destination_city_id, travel_date, departure_time_window, vehicle_type_code)
        )`);

        await db.query(`ALTER TABLE city_to_city_details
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
            ADD COLUMN IF NOT EXISTS seat_reservation_status VARCHAR(30) DEFAULT 'none'`);
        ensured = true;
    },

    // --- Cities ---
    async listCities({ activeOnly = false } = {}) {
        const where = activeOnly ? "WHERE is_active = TRUE" : "";
        const res = await db.query(`SELECT * FROM intercity_cities ${where} ORDER BY name ASC`);
        return res.rows.map(mapCityRow);
    },

    async findCityById(id, client = db) {
        if (!isValidUuid(id)) return null;
        const res = await client.query("SELECT * FROM intercity_cities WHERE id = $1 LIMIT 1", [normalizeUuid(id)]);
        return mapCityRow(res.rows[0]);
    },

    async findNearestActiveCity(lat, lng, maxDistanceKm = 60, client = db) {
        const parsedLat = Number(lat);
        const parsedLng = Number(lng);
        if (!Number.isFinite(parsedLat) || !Number.isFinite(parsedLng)) return null;
        const res = await client.query("SELECT * FROM intercity_cities");
        let closest = null;
        let minDist = Infinity;
        for (const row of res.rows) {
            const dist = haversineKm(parsedLat, parsedLng, Number(row.latitude), Number(row.longitude));
            if (dist <= maxDistanceKm && dist < minDist) {
                minDist = dist;
                closest = mapCityRow(row);
            }
        }
        if (closest && !closest.is_active) {
            throw createHttpError(`City "${closest.name}" is inactive and unavailable for Intercity bookings`, 400);
        }
        return closest;
    },

    async createCity({ name, latitude, longitude, is_active = true }) {
        const cleanName = normalizeCityName(name);
        if (!cleanName || cleanName.length < 2 || cleanName.length > 100) {
            throw createHttpError("City name must be between 2 and 100 characters", 400);
        }
        const lat = parseFinite(latitude, "latitude");
        const lng = parseFinite(longitude, "longitude");
        if (lat < -90 || lat > 90) throw createHttpError("latitude must be between -90 and 90", 400);
        if (lng < -180 || lng > 180) throw createHttpError("longitude must be between -180 and 180", 400);

        try {
            const res = await db.query(
                `INSERT INTO intercity_cities (name, latitude, longitude, is_active)
                 VALUES ($1, $2, $3, $4)
                 RETURNING *`,
                [cleanName, Number(lat.toFixed(6)), Number(lng.toFixed(6)), is_active !== false]
            );
            return mapCityRow(res.rows[0]);
        } catch (err) {
            if (err.code === "23505") {
                throw createHttpError(`A supported city named "${cleanName}" already exists`, 409);
            }
            throw err;
        }
    },

    async updateCity(id, { name, latitude, longitude, is_active }) {
        if (!isValidUuid(id)) throw createHttpError("Valid city UUID is required", 400);
        const existing = await this.findCityById(id);
        if (!existing) throw createHttpError("Supported city not found", 404);

        const cleanName = name !== undefined ? normalizeCityName(name) : existing.name;
        if (!cleanName || cleanName.length < 2 || cleanName.length > 100) {
            throw createHttpError("City name must be between 2 and 100 characters", 400);
        }
        const lat = latitude !== undefined ? parseFinite(latitude, "latitude") : existing.latitude;
        const lng = longitude !== undefined ? parseFinite(longitude, "longitude") : existing.longitude;
        if (lat < -90 || lat > 90) throw createHttpError("latitude must be between -90 and 90", 400);
        if (lng < -180 || lng > 180) throw createHttpError("longitude must be between -180 and 180", 400);

        try {
            const res = await db.query(
                `UPDATE intercity_cities
                 SET name = $2,
                     latitude = $3,
                     longitude = $4,
                     is_active = $5,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                 RETURNING *`,
                [
                    normalizeUuid(id),
                    cleanName,
                    Number(lat.toFixed(6)),
                    Number(lng.toFixed(6)),
                    is_active !== undefined ? Boolean(is_active) : existing.is_active
                ]
            );
            return mapCityRow(res.rows[0]);
        } catch (err) {
            if (err.code === "23505") {
                throw createHttpError(`A supported city named "${cleanName}" already exists`, 409);
            }
            throw err;
        }
    },

    async deleteCity(id) {
        if (!isValidUuid(id)) throw createHttpError("Valid city UUID is required", 400);
        try {
            const res = await db.query("DELETE FROM intercity_cities WHERE id = $1 RETURNING id", [normalizeUuid(id)]);
            if (!res.rows[0]) throw createHttpError("Supported city not found", 404);
            return true;
        } catch (err) {
            if (err.code === "23503" || err.code === "23001") {
                throw createHttpError("Cannot delete city because it is referenced by existing Intercity corridors or shared pools", 409);
            }
            throw err;
        }
    },

    // --- Corridors ---
    async listCorridors({ originCityId = null, destinationCityId = null, activeOnly = false } = {}) {
        const conditions = [];
        const params = [];
        if (originCityId) {
            if (!isValidUuid(originCityId)) throw createHttpError("Invalid origin_city_id UUID", 400);
            params.push(normalizeUuid(originCityId));
            conditions.push(`c.origin_city_id = $${params.length}`);
        }
        if (destinationCityId) {
            if (!isValidUuid(destinationCityId)) throw createHttpError("Invalid destination_city_id UUID", 400);
            params.push(normalizeUuid(destinationCityId));
            conditions.push(`c.destination_city_id = $${params.length}`);
        }
        if (activeOnly) {
            conditions.push("c.is_active = TRUE AND oc.is_active = TRUE AND dc.is_active = TRUE");
        }
        const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
        const res = await db.query(
            `SELECT c.*,
                    oc.name AS origin_city_name,
                    dc.name AS destination_city_name
             FROM intercity_corridors c
             JOIN intercity_cities oc ON oc.id = c.origin_city_id
             JOIN intercity_cities dc ON dc.id = c.destination_city_id
             ${where}
             ORDER BY oc.name ASC, dc.name ASC, c.created_at DESC`,
            params
        );
        return res.rows.map(mapCorridorRow);
    },

    async findCorridorById(id, client = db) {
        if (!isValidUuid(id)) return null;
        const res = await client.query(
            `SELECT c.*, oc.name AS origin_city_name, dc.name AS destination_city_name
             FROM intercity_corridors c
             JOIN intercity_cities oc ON oc.id = c.origin_city_id
             JOIN intercity_cities dc ON dc.id = c.destination_city_id
             WHERE c.id = $1
             LIMIT 1`,
            [normalizeUuid(id)]
        );
        return mapCorridorRow(res.rows[0]);
    },

    async findMatchingActiveCorridor({ originCityId, destinationCityId, vehicleTypeCode }, client = db) {
        const vehicleCode = normalizeVehicleCode(vehicleTypeCode);
        const res = await client.query(
            `SELECT c.*, oc.name AS origin_city_name, dc.name AS destination_city_name
             FROM intercity_corridors c
             JOIN intercity_cities oc ON oc.id = c.origin_city_id
             JOIN intercity_cities dc ON dc.id = c.destination_city_id
             WHERE c.origin_city_id = $1
               AND c.destination_city_id = $2
               AND c.is_active = TRUE
               AND oc.is_active = TRUE
               AND dc.is_active = TRUE
               AND (
                   LOWER(TRIM(COALESCE(c.vehicle_type_code, ''))) = $3
                   OR LOWER(TRIM(COALESCE(c.vehicle_type_code, ''))) = ''
               )
             ORDER BY CASE WHEN LOWER(TRIM(COALESCE(c.vehicle_type_code, ''))) = $3 THEN 0 ELSE 1 END
             LIMIT 1`,
            [normalizeUuid(originCityId), normalizeUuid(destinationCityId), vehicleCode]
        );
        return mapCorridorRow(res.rows[0]);
    },

    async _validateCorridorFields(payload) {
        const originId = normalizeUuid(payload.origin_city_id);
        const destId = normalizeUuid(payload.destination_city_id);
        if (!isValidUuid(originId) || !isValidUuid(destId)) {
            throw createHttpError("Valid origin_city_id and destination_city_id UUIDs are required", 400);
        }
        if (originId === destId) {
            throw createHttpError("Origin and destination cities must be different", 400);
        }

        const [originCity, destCity] = await Promise.all([
            this.findCityById(originId),
            this.findCityById(destId)
        ]);
        if (!originCity || !destCity) {
            throw createHttpError("Origin or destination supported city not found", 404);
        }

        const baseFare = parseFinite(payload.base_fare, "base_fare");
        const includedDistance = parseFinite(payload.included_distance_km, "included_distance_km");
        const extraPerKm = parseFinite(payload.extra_per_km_rate, "extra_per_km_rate");
        if (baseFare < 0 || includedDistance < 0 || extraPerKm < 0) {
            throw createHttpError("Corridor fare and distance values must be non-negative", 400);
        }

        const tollMode = String(payload.toll_mode || "use_global").trim();
        if (!CORRIDOR_TOLL_MODES.has(tollMode)) {
            throw createHttpError("Invalid corridor toll_mode", 400);
        }

        const tollAmount = payload.toll_amount === undefined || payload.toll_amount === null || payload.toll_amount === ""
            ? 0
            : parseFinite(payload.toll_amount, "toll_amount");
        if (tollAmount < 0) {
            throw createHttpError("toll_amount must be non-negative", 400);
        }

        const vehicleCode = normalizeVehicleCode(payload.vehicle_type_code) || null;
        return {
            origin_city_id: originId,
            destination_city_id: destId,
            vehicle_type_code: vehicleCode,
            base_fare: Number(baseFare.toFixed(2)),
            included_distance_km: Number(includedDistance.toFixed(2)),
            extra_per_km_rate: Number(extraPerKm.toFixed(2)),
            toll_mode: tollMode,
            toll_amount: Number(tollAmount.toFixed(2)),
            is_active: payload.is_active !== false
        };
    },

    async createCorridor(payload) {
        const clean = await this._validateCorridorFields(payload);
        try {
            const res = await db.query(
                `INSERT INTO intercity_corridors (
                    origin_city_id, destination_city_id, vehicle_type_code,
                    base_fare, included_distance_km, extra_per_km_rate,
                    toll_mode, toll_amount, is_active
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                 RETURNING id`,
                [
                    clean.origin_city_id,
                    clean.destination_city_id,
                    clean.vehicle_type_code,
                    clean.base_fare,
                    clean.included_distance_km,
                    clean.extra_per_km_rate,
                    clean.toll_mode,
                    clean.toll_amount,
                    clean.is_active
                ]
            );
            return this.findCorridorById(res.rows[0].id);
        } catch (err) {
            if (err.code === "23505") {
                throw createHttpError("An active corridor with the same origin city, destination city, and vehicle category already exists", 409);
            }
            throw err;
        }
    },

    async updateCorridor(id, payload) {
        if (!isValidUuid(id)) throw createHttpError("Valid corridor UUID is required", 400);
        const existing = await this.findCorridorById(id);
        if (!existing) throw createHttpError("Corridor not found", 404);

        const merged = {
            origin_city_id: payload.origin_city_id ?? existing.origin_city_id,
            destination_city_id: payload.destination_city_id ?? existing.destination_city_id,
            vehicle_type_code: payload.vehicle_type_code !== undefined ? payload.vehicle_type_code : existing.vehicle_type_code,
            base_fare: payload.base_fare !== undefined ? payload.base_fare : existing.base_fare,
            included_distance_km: payload.included_distance_km !== undefined ? payload.included_distance_km : existing.included_distance_km,
            extra_per_km_rate: payload.extra_per_km_rate !== undefined ? payload.extra_per_km_rate : existing.extra_per_km_rate,
            toll_mode: payload.toll_mode !== undefined ? payload.toll_mode : existing.toll_mode,
            toll_amount: payload.toll_amount !== undefined ? payload.toll_amount : existing.toll_amount,
            is_active: payload.is_active !== undefined ? Boolean(payload.is_active) : existing.is_active
        };
        const clean = await this._validateCorridorFields(merged);

        try {
            await db.query(
                `UPDATE intercity_corridors
                 SET origin_city_id = $2,
                     destination_city_id = $3,
                     vehicle_type_code = $4,
                     base_fare = $5,
                     included_distance_km = $6,
                     extra_per_km_rate = $7,
                     toll_mode = $8,
                     toll_amount = $9,
                     is_active = $10,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1`,
                [
                    normalizeUuid(id),
                    clean.origin_city_id,
                    clean.destination_city_id,
                    clean.vehicle_type_code,
                    clean.base_fare,
                    clean.included_distance_km,
                    clean.extra_per_km_rate,
                    clean.toll_mode,
                    clean.toll_amount,
                    clean.is_active
                ]
            );
            return this.findCorridorById(id);
        } catch (err) {
            if (err.code === "23505") {
                throw createHttpError("An active corridor with the same origin city, destination city, and vehicle category already exists", 409);
            }
            throw err;
        }
    },

    async deleteCorridor(id) {
        if (!isValidUuid(id)) throw createHttpError("Valid corridor UUID is required", 400);
        const res = await db.query("DELETE FROM intercity_corridors WHERE id = $1 RETURNING id", [normalizeUuid(id)]);
        if (!res.rows[0]) throw createHttpError("Corridor not found", 404);
        return true;
    },

    // --- Settings ---
    async getSettings(client = db) {
        const res = await client.query("SELECT * FROM intercity_settings WHERE singleton_key = 'default' LIMIT 1");
        return mapSettingsRow(res.rows[0]);
    },

    async upsertSettings(payload = {}) {
        const existing = await this.getSettings();
        const merged = { ...existing, ...payload };

        const fallbackBase = parseFinite(merged.fallback_base_fare, "fallback_base_fare");
        const fallbackPerKm = parseFinite(merged.fallback_per_km_rate, "fallback_per_km_rate");
        const fallbackMin = parseFinite(merged.fallback_min_fare, "fallback_min_fare");
        const fallbackMinDist = parseFinite(merged.fallback_min_distance_km, "fallback_min_distance_km");
        if (fallbackBase < 0 || fallbackPerKm < 0 || fallbackMin < 0 || fallbackMinDist < 0) {
            throw createHttpError("Fallback fares and distances must be non-negative", 400);
        }

        const personalEnabled = merged.personal_enabled !== false;
        const sharedEnabled = merged.shared_enabled !== false;
        if (!personalEnabled && !sharedEnabled) {
            throw createHttpError("At least one Intercity booking mode (personal or shared) must remain enabled", 400);
        }

        const personalMultiplier = parseFinite(merged.personal_multiplier, "personal_multiplier");
        if (personalMultiplier <= 0) {
            throw createHttpError("personal_multiplier must be greater than 0", 400);
        }

        const sharedPricingMode = String(merged.shared_pricing_mode || "split_total_by_capacity").trim();
        if (!SHARED_PRICING_MODES.has(sharedPricingMode)) {
            throw createHttpError("Invalid shared_pricing_mode", 400);
        }

        const sharedPerSeat = parseFinite(merged.shared_per_seat_rate, "shared_per_seat_rate");
        const sharedSeatPct = parseFinite(merged.shared_seat_percentage, "shared_seat_percentage");
        if (sharedPerSeat < 0) throw createHttpError("shared_per_seat_rate must be non-negative", 400);
        if (sharedSeatPct <= 0 || sharedSeatPct > 100) {
            throw createHttpError("shared_seat_percentage must be greater than 0 and at most 100", 400);
        }

        const minSeats = parseFinite(merged.shared_min_seats_per_booking, "shared_min_seats_per_booking");
        const maxSeats = parseFinite(merged.shared_max_seats_per_booking, "shared_max_seats_per_booking");
        if (!Number.isInteger(minSeats) || minSeats < 1) {
            throw createHttpError("shared_min_seats_per_booking must be an integer >= 1", 400);
        }
        if (!Number.isInteger(maxSeats) || maxSeats < minSeats) {
            throw createHttpError("shared_max_seats_per_booking must be an integer >= minimum seats", 400);
        }

        const defaultTollMode = String(merged.default_toll_mode || "included_in_fare").trim();
        if (!TOLL_MODES.has(defaultTollMode)) {
            throw createHttpError("Invalid default_toll_mode", 400);
        }
        const separateToll = parseFinite(merged.separate_toll_amount, "separate_toll_amount");
        const corridorDefaultToll = parseFinite(merged.corridor_default_toll_amount, "corridor_default_toll_amount");
        if (separateToll < 0 || corridorDefaultToll < 0) {
            throw createHttpError("Toll amounts must be non-negative", 400);
        }

        const rawRates = Array.isArray(merged.vehicle_rates) ? merged.vehicle_rates : [];
        const seen = new Set();
        const normalizedRates = [];
        for (const item of rawRates) {
            const code = normalizeVehicleCode(item?.vehicle_type_code);
            if (!code || seen.has(code)) {
                throw createHttpError("Each vehicle_rates entry requires a unique vehicle_type_code", 400);
            }
            seen.add(code);
            const vBase = parseFinite(item.base_fare, `${code} base_fare`);
            const vPerKm = parseFinite(item.per_km_rate, `${code} per_km_rate`);
            const vMin = parseFinite(item.min_fare, `${code} min_fare`);
            if (vBase < 0 || vPerKm < 0 || vMin < 0) {
                throw createHttpError(`Vehicle rate values for ${code} must be non-negative`, 400);
            }
            normalizedRates.push({
                vehicle_type_code: code,
                base_fare: Number(vBase.toFixed(2)),
                per_km_rate: Number(vPerKm.toFixed(2)),
                min_fare: Number(vMin.toFixed(2)),
                is_active: item.is_active !== false
            });
        }

        const res = await db.query(
            `INSERT INTO intercity_settings (
                singleton_key,
                fallback_enabled, fallback_base_fare, fallback_per_km_rate, fallback_min_fare, fallback_min_distance_km,
                vehicle_rates,
                personal_enabled, personal_multiplier,
                shared_enabled, shared_pricing_mode, shared_per_seat_rate, shared_seat_percentage,
                shared_min_seats_per_booking, shared_max_seats_per_booking, shared_use_vehicle_seating_capacity,
                motorway_toll_enabled, default_toll_mode, separate_toll_amount, corridor_default_toll_amount,
                toll_disclosure_note, updated_at
            ) VALUES (
                'default', $1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, CURRENT_TIMESTAMP
            )
            ON CONFLICT (singleton_key) DO UPDATE SET
                fallback_enabled = EXCLUDED.fallback_enabled,
                fallback_base_fare = EXCLUDED.fallback_base_fare,
                fallback_per_km_rate = EXCLUDED.fallback_per_km_rate,
                fallback_min_fare = EXCLUDED.fallback_min_fare,
                fallback_min_distance_km = EXCLUDED.fallback_min_distance_km,
                vehicle_rates = EXCLUDED.vehicle_rates,
                personal_enabled = EXCLUDED.personal_enabled,
                personal_multiplier = EXCLUDED.personal_multiplier,
                shared_enabled = EXCLUDED.shared_enabled,
                shared_pricing_mode = EXCLUDED.shared_pricing_mode,
                shared_per_seat_rate = EXCLUDED.shared_per_seat_rate,
                shared_seat_percentage = EXCLUDED.shared_seat_percentage,
                shared_min_seats_per_booking = EXCLUDED.shared_min_seats_per_booking,
                shared_max_seats_per_booking = EXCLUDED.shared_max_seats_per_booking,
                shared_use_vehicle_seating_capacity = EXCLUDED.shared_use_vehicle_seating_capacity,
                motorway_toll_enabled = EXCLUDED.motorway_toll_enabled,
                default_toll_mode = EXCLUDED.default_toll_mode,
                separate_toll_amount = EXCLUDED.separate_toll_amount,
                corridor_default_toll_amount = EXCLUDED.corridor_default_toll_amount,
                toll_disclosure_note = EXCLUDED.toll_disclosure_note,
                updated_at = CURRENT_TIMESTAMP
            RETURNING *`,
            [
                merged.fallback_enabled !== false,
                Number(fallbackBase.toFixed(2)),
                Number(fallbackPerKm.toFixed(2)),
                Number(fallbackMin.toFixed(2)),
                Number(fallbackMinDist.toFixed(2)),
                JSON.stringify(normalizedRates),
                personalEnabled,
                Number(personalMultiplier.toFixed(2)),
                sharedEnabled,
                sharedPricingMode,
                Number(sharedPerSeat.toFixed(2)),
                Number(sharedSeatPct.toFixed(2)),
                minSeats,
                maxSeats,
                merged.shared_use_vehicle_seating_capacity !== false,
                merged.motorway_toll_enabled !== false,
                defaultTollMode,
                Number(separateToll.toFixed(2)),
                Number(corridorDefaultToll.toFixed(2)),
                String(merged.toll_disclosure_note || DEFAULT_SETTINGS.toll_disclosure_note).trim().slice(0, 300)
            ]
        );
        return mapSettingsRow(res.rows[0]);
    },

    // --- Shared Seat Inventory ---
    async expireOverdueScheduledRidesInTx(client) {
        const overdueRes = await client.query(
            `SELECT id
             FROM rides
             WHERE service_type = 'city_to_city'
               AND status = 'placed'
               AND scheduled_pickup_at IS NOT NULL
               AND scheduled_pickup_at <= CURRENT_TIMESTAMP
             FOR UPDATE SKIP LOCKED`
        );
        for (const row of overdueRes.rows) {
            await client.query(
                `UPDATE rides
                 SET status = 'cancelled',
                     cancelled_by = 'system',
                     cancellation_reason = 'Scheduled departure time expired',
                     cancelled_at = CURRENT_TIMESTAMP,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1 AND status = 'placed'`,
                [row.id]
            );
            await client.query(
                `UPDATE ride_offers
                 SET status = 'expired'
                 WHERE ride_id = $1 AND status = 'pending'`,
                [row.id]
            );
            await this.releaseSharedSeatsForRideInTx(client, row.id);
        }
        return overdueRes.rows.length;
    },

    async expireOverdueScheduledRides() {
        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");
            const count = await this.expireOverdueScheduledRidesInTx(client);
            await client.query("COMMIT");
            return count;
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    },

    async peekSharedAvailability({
        originCityId,
        destinationCityId,
        travelDate,
        departureTimeWindow,
        vehicleTypeCode,
        defaultTotalSeats = 4
    }, client = db) {
        if (client === db) {
            await this.expireOverdueScheduledRides().catch(() => {});
        }
        const res = await client.query(
            `SELECT *
             FROM intercity_shared_pools
             WHERE origin_city_id = $1
               AND destination_city_id = $2
               AND travel_date = $3::date
               AND departure_time_window = $4
               AND vehicle_type_code = $5
             LIMIT 1`,
            [
                normalizeUuid(originCityId),
                normalizeUuid(destinationCityId),
                travelDate,
                String(departureTimeWindow).trim(),
                normalizeVehicleCode(vehicleTypeCode)
            ]
        );
        const poolRow = res.rows[0];
        if (!poolRow) {
            return {
                pool_id: null,
                total_seats: defaultTotalSeats,
                reserved_seats: 0,
                remaining_seats: defaultTotalSeats
            };
        }
        return {
            pool_id: poolRow.id,
            total_seats: Number(poolRow.total_seats),
            reserved_seats: Number(poolRow.reserved_seats),
            remaining_seats: Math.max(0, Number(poolRow.total_seats) - Number(poolRow.reserved_seats))
        };
    },

    async reserveSharedSeatsInTx(client, {
        originCityId,
        destinationCityId,
        travelDate,
        departureTimeWindow,
        vehicleTypeCode,
        totalSeats,
        seatsRequested
    }) {
        await this.expireOverdueScheduledRidesInTx(client);

        const cleanOrigin = normalizeUuid(originCityId);
        const cleanDest = normalizeUuid(destinationCityId);
        const cleanWindow = String(departureTimeWindow).trim();
        const cleanVehicle = normalizeVehicleCode(vehicleTypeCode);

        await client.query(
            `INSERT INTO intercity_shared_pools (
                origin_city_id, destination_city_id, travel_date, departure_time_window, vehicle_type_code, total_seats, reserved_seats
             ) VALUES ($1, $2, $3::date, $4, $5, $6, 0)
             ON CONFLICT (origin_city_id, destination_city_id, travel_date, departure_time_window, vehicle_type_code)
             DO NOTHING`,
            [cleanOrigin, cleanDest, travelDate, cleanWindow, cleanVehicle, totalSeats]
        );

        const lockRes = await client.query(
            `SELECT *
             FROM intercity_shared_pools
             WHERE origin_city_id = $1
               AND destination_city_id = $2
               AND travel_date = $3::date
               AND departure_time_window = $4
               AND vehicle_type_code = $5
             FOR UPDATE`,
            [cleanOrigin, cleanDest, travelDate, cleanWindow, cleanVehicle]
        );
        const poolRow = lockRes.rows[0];
        if (!poolRow) {
            throw createHttpError("Failed to initialize shared seat inventory", 500);
        }

        const total = Number(poolRow.total_seats);
        const reserved = Number(poolRow.reserved_seats);
        const remaining = total - reserved;

        if (seatsRequested > remaining) {
            throw createHttpError(
                `Overbooking prevented: requested ${seatsRequested} seat(s) but only ${Math.max(0, remaining)} remaining`,
                409
            );
        }

        const updRes = await client.query(
            `UPDATE intercity_shared_pools
             SET reserved_seats = reserved_seats + $2,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING *`,
            [poolRow.id, seatsRequested]
        );
        const updated = updRes.rows[0];
        return {
            pool_id: updated.id,
            total_seats: Number(updated.total_seats),
            reserved_seats: Number(updated.reserved_seats),
            remaining_seats: Math.max(0, Number(updated.total_seats) - Number(updated.reserved_seats))
        };
    },

    async releaseSharedSeatsForRideInTx(client, rideId) {
        const detailRes = await client.query(
            `SELECT ride_id, shared_pool_id, seats_reserved, seat_reservation_status
             FROM city_to_city_details
             WHERE ride_id = $1
             FOR UPDATE`,
            [rideId]
        );
        const detail = detailRes.rows[0];
        if (!detail || detail.seat_reservation_status !== "reserved" || !detail.shared_pool_id || Number(detail.seats_reserved) <= 0) {
            return null;
        }

        const poolRes = await client.query(
            `UPDATE intercity_shared_pools
             SET reserved_seats = GREATEST(0, reserved_seats - $2),
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING *`,
            [detail.shared_pool_id, Number(detail.seats_reserved)]
        );
        const updatedPool = poolRes.rows[0];
        const remaining = updatedPool
            ? Math.max(0, Number(updatedPool.total_seats) - Number(updatedPool.reserved_seats))
            : null;

        await client.query(
            `UPDATE city_to_city_details
             SET seat_reservation_status = 'released',
                 seats_remaining = COALESCE($2, seats_remaining)
             WHERE ride_id = $1`,
            [rideId, remaining]
        );

        return updatedPool;
    }
};

module.exports = IntercityModel;
