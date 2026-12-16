const db = require("../config/db");
const { createHttpError, isValidUuid, normalizeUuid } = require("../utils/validation");
const {
    round2,
    normalizeVehicleCode,
    isPointInOperationalZone
} = require("../services/cabPricing.service");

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

function normalizeZoneBoundary(payload = {}) {
    if (payload.polygon_coordinates && typeof payload.polygon_coordinates === "object") {
        const poly = payload.polygon_coordinates;
        if (poly.type === "circle") {
            const cLat = parseFinite(poly.center_lat, "center_lat");
            const cLng = parseFinite(poly.center_lng, "center_lng");
            const radiusKm = parseFinite(poly.radius_km, "radius_km");
            if (cLat < -90 || cLat > 90 || cLng < -180 || cLng > 180 || radiusKm <= 0) {
                throw createHttpError("Zone circle boundary requires valid coordinates and positive radius_km", 400);
            }
            return { type: "circle", center_lat: Number(cLat.toFixed(6)), center_lng: Number(cLng.toFixed(6)), radius_km: round2(radiusKm) };
        }
        return poly;
    }

    const cLat = parseFinite(payload.center_lat, "center_lat");
    const cLng = parseFinite(payload.center_lng, "center_lng");
    const radiusKm = parseFinite(payload.radius_km, "radius_km");
    if (cLat < -90 || cLat > 90 || cLng < -180 || cLng > 180 || radiusKm <= 0) {
        throw createHttpError("Zone boundary requires valid center_lat, center_lng, and radius_km > 0", 400);
    }
    return {
        type: "circle",
        center_lat: Number(cLat.toFixed(6)),
        center_lng: Number(cLng.toFixed(6)),
        radius_km: round2(radiusKm)
    };
}

function mapZoneRow(row) {
    if (!row) return null;
    const poly = row.polygon_coordinates || {};
    return {
        ...row,
        is_active: row.is_active !== false,
        center_lat: poly.type === "circle" ? Number(poly.center_lat) : null,
        center_lng: poly.type === "circle" ? Number(poly.center_lng) : null,
        radius_km: poly.type === "circle" ? Number(poly.radius_km) : null
    };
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
        waiting_charge_per_min: Number(row.waiting_charge_per_min || 0),
        night_surcharge_flat: Number(row.night_surcharge_flat || 0),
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
        waiting_charge_per_min: Number(row.waiting_charge_per_min || 0),
        in_transit_per_min_charge: Number(row.in_transit_per_min_charge || 0),
        per_minute_rate: Number(row.in_transit_per_min_charge || 0),
        night_surcharge_flat: Number(row.night_surcharge_flat || 0)
    };
}

function mapSurgeRuleRow(row) {
    return {
        id: row?.id || null,
        is_enabled: row ? Boolean(row.is_enabled) : false,
        min_rides_threshold: Number(row?.min_rides_threshold ?? 2),
        demand_driver_ratio: Number(row?.demand_driver_ratio ?? 1.1),
        min_multiplier: Number(row?.min_multiplier ?? 1.1),
        max_multiplier: Number(row?.max_multiplier ?? 2.5),
        driver_bonus_share_percent: Number(row?.driver_bonus_share_percent ?? 100),
        cooldown_seconds: Number(row?.cooldown_seconds ?? 100),
        night_surcharge_enabled: Boolean(row?.night_surcharge_enabled),
        night_start_hour: Number(row?.night_start_hour ?? 22),
        night_end_hour: Number(row?.night_end_hour ?? 5),
        updated_at: row?.updated_at || null
    };
}

let tablesEnsured = false;
let ensurePromise = null;

const CabModel = {
    async ensureTables() {
        if (tablesEnsured) return;
        if (ensurePromise) return ensurePromise;

        ensurePromise = (async () => {
            try {
                await db.query(`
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
                `);
                tablesEnsured = true;
            } finally {
                ensurePromise = null;
            }
        })();

        return ensurePromise;
    },

    // --- Operational Zones ---
    async listZones({ activeOnly = false } = {}) {
        const where = activeOnly ? "WHERE is_active = TRUE" : "";
        const res = await db.query(
            `SELECT * FROM operational_zones ${where} ORDER BY city ASC, name ASC`
        );
        return res.rows.map(mapZoneRow);
    },

    async findZoneById(id, client = db) {
        if (!isValidUuid(id)) return null;
        const res = await client.query("SELECT * FROM operational_zones WHERE id = $1 LIMIT 1", [normalizeUuid(id)]);
        return mapZoneRow(res.rows[0]);
    },

    async createZone(payload = {}) {
        const name = String(payload.name || "").trim().replace(/\s+/g, " ");
        const city = String(payload.city || "").trim().replace(/\s+/g, " ");
        if (name.length < 2 || name.length > 100) {
            throw createHttpError("Zone name must be between 2 and 100 characters", 400);
        }
        if (city.length < 2 || city.length > 50) {
            throw createHttpError("City name must be between 2 and 50 characters", 400);
        }
        const boundary = normalizeZoneBoundary(payload);
        const isActive = payload.is_active !== false;

        const dupRes = await db.query(
            "SELECT id FROM operational_zones WHERE LOWER(TRIM(name)) = LOWER($1) LIMIT 1",
            [name]
        );
        if (dupRes.rows[0]) {
            throw createHttpError(`Operational zone "${name}" already exists`, 409);
        }

        try {
            const res = await db.query(
                `INSERT INTO operational_zones (name, city, polygon_coordinates, is_active)
                 VALUES ($1, $2, $3::jsonb, $4)
                 RETURNING *`,
                [name, city, JSON.stringify(boundary), isActive]
            );
            return mapZoneRow(res.rows[0]);
        } catch (err) {
            if (err.code === "23505") {
                throw createHttpError(`Operational zone "${name}" already exists`, 409);
            }
            throw err;
        }
    },

    async updateZone(id, payload = {}) {
        if (!isValidUuid(id)) throw createHttpError("Valid zone UUID is required", 400);
        const existing = await this.findZoneById(id);
        if (!existing) throw createHttpError("Operational zone not found", 404);

        const name = payload.name !== undefined ? String(payload.name).trim().replace(/\s+/g, " ") : existing.name;
        const city = payload.city !== undefined ? String(payload.city).trim().replace(/\s+/g, " ") : existing.city;
        if (name.length < 2 || name.length > 100) {
            throw createHttpError("Zone name must be between 2 and 100 characters", 400);
        }
        if (city.length < 2 || city.length > 50) {
            throw createHttpError("City name must be between 2 and 50 characters", 400);
        }

        const boundary =
            payload.polygon_coordinates !== undefined || payload.center_lat !== undefined
                ? normalizeZoneBoundary({
                    polygon_coordinates: payload.polygon_coordinates,
                    center_lat: payload.center_lat ?? existing.center_lat,
                    center_lng: payload.center_lng ?? existing.center_lng,
                    radius_km: payload.radius_km ?? existing.radius_km
                })
                : existing.polygon_coordinates;
        const isActive = payload.is_active !== undefined ? Boolean(payload.is_active) : existing.is_active;

        const dupRes = await db.query(
            "SELECT id FROM operational_zones WHERE LOWER(TRIM(name)) = LOWER($1) AND id != $2 LIMIT 1",
            [name, normalizeUuid(id)]
        );
        if (dupRes.rows[0]) {
            throw createHttpError(`Operational zone "${name}" already exists`, 409);
        }

        try {
            const res = await db.query(
                `UPDATE operational_zones
                 SET name = $2, city = $3, polygon_coordinates = $4::jsonb, is_active = $5
                 WHERE id = $1
                 RETURNING *`,
                [normalizeUuid(id), name, city, JSON.stringify(boundary), isActive]
            );
            return mapZoneRow(res.rows[0]);
        } catch (err) {
            if (err.code === "23505") {
                throw createHttpError(`Operational zone "${name}" already exists`, 409);
            }
            throw err;
        }
    },

    async deleteZone(id) {
        if (!isValidUuid(id)) throw createHttpError("Valid zone UUID is required", 400);
        const res = await db.query("DELETE FROM operational_zones WHERE id = $1 RETURNING id", [normalizeUuid(id)]);
        if (!res.rows[0]) throw createHttpError("Operational zone not found", 404);
        return true;
    },

    async resolvePickupZone(lat, lng, client = db) {
        const res = await client.query(
            "SELECT * FROM operational_zones WHERE is_active = TRUE ORDER BY created_at DESC, name ASC"
        );
        for (const row of res.rows) {
            if (isPointInOperationalZone(Number(lat), Number(lng), row.polygon_coordinates)) {
                return mapZoneRow(row);
            }
        }
        return null;
    },

    // --- Global Cab Vehicle Fares ---
    async listVehicleFares() {
        const res = await db.query("SELECT * FROM cab_vehicle_fares ORDER BY vehicle_type_code ASC");
        return res.rows.map(mapVehicleFareRow);
    },

    async findActiveVehicleFare(vehicleTypeCode, client = db) {
        const code = normalizeVehicleCode(vehicleTypeCode);
        if (!code) return null;
        const res = await client.query(
            "SELECT * FROM cab_vehicle_fares WHERE LOWER(TRIM(vehicle_type_code)) = $1 AND is_active = TRUE LIMIT 1",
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
        const waitRate = parseFinite(payload.waiting_charge_per_min ?? 0, "waiting_charge_per_min");
        const nightFlat = parseFinite(payload.night_surcharge_flat ?? 0, "night_surcharge_flat");
        if (baseFare < 0 || minDist < 0 || minFare < 0 || perKmRate < 0 || perMinRate < 0 || waitRate < 0 || nightFlat < 0) {
            throw createHttpError("Fare rates and distances must be non-negative", 400);
        }
        const isActive = payload.is_active !== false;

        const res = await db.query(
            `INSERT INTO cab_vehicle_fares (
                vehicle_type_code, base_fare, min_distance_km, min_fare,
                per_km_rate, per_minute_rate, waiting_charge_per_min, night_surcharge_flat, is_active, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP)
             ON CONFLICT (vehicle_type_code) DO UPDATE SET
                base_fare = EXCLUDED.base_fare,
                min_distance_km = EXCLUDED.min_distance_km,
                min_fare = EXCLUDED.min_fare,
                per_km_rate = EXCLUDED.per_km_rate,
                per_minute_rate = EXCLUDED.per_minute_rate,
                waiting_charge_per_min = EXCLUDED.waiting_charge_per_min,
                night_surcharge_flat = EXCLUDED.night_surcharge_flat,
                is_active = EXCLUDED.is_active,
                updated_at = CURRENT_TIMESTAMP
             RETURNING *`,
            [code, round2(baseFare), round2(minDist), round2(minFare), round2(perKmRate), round2(perMinRate), round2(waitRate), round2(nightFlat), isActive]
        );
        return mapVehicleFareRow(res.rows[0]);
    },

    async deleteVehicleFare(vehicleTypeCode) {
        const code = normalizeVehicleCode(vehicleTypeCode);
        if (!code) throw createHttpError("vehicle_type_code is required", 400);
        const res = await db.query(
            "DELETE FROM cab_vehicle_fares WHERE LOWER(TRIM(vehicle_type_code)) = $1 RETURNING id",
            [code]
        );
        if (!res.rows[0]) throw createHttpError("Cab vehicle fare rule not found", 404);
        return true;
    },

    // --- Zone Fare Overrides ---
    async listZoneFares() {
        const res = await db.query(
            `SELECT zf.*, oz.name AS zone_name, oz.city AS zone_city
             FROM zone_fare_configs zf
             JOIN operational_zones oz ON oz.id = zf.zone_id
             ORDER BY oz.city ASC, oz.name ASC, zf.vehicle_type_code ASC`
        );
        return res.rows.map(mapZoneFareRow);
    },

    async findZoneFareOverride(zoneId, vehicleTypeCode, client = db) {
        if (!isValidUuid(zoneId)) return null;
        const code = normalizeVehicleCode(vehicleTypeCode);
        if (!code) return null;
        const res = await client.query(
            `SELECT * FROM zone_fare_configs
             WHERE zone_id = $1 AND LOWER(TRIM(vehicle_type_code)) = $2
             LIMIT 1`,
            [normalizeUuid(zoneId), code]
        );
        return mapZoneFareRow(res.rows[0]);
    },

    async upsertZoneFare(payload = {}) {
        const zoneId = normalizeUuid(payload.zone_id);
        if (!isValidUuid(zoneId)) throw createHttpError("Valid zone_id UUID is required", 400);
        const zone = await this.findZoneById(zoneId);
        if (!zone) throw createHttpError("Operational zone not found", 404);

        const code = normalizeVehicleCode(payload.vehicle_type_code);
        if (!code) throw createHttpError("vehicle_type_code is required", 400);

        const baseFare = parseFinite(payload.base_fare ?? 0, "base_fare");
        const minDist = parseFinite(payload.min_distance_km, "min_distance_km");
        const minFare = parseFinite(payload.min_fare, "min_fare");
        const perKmRate = parseFinite(payload.per_km_rate, "per_km_rate");
        const waitRate = parseFinite(payload.waiting_charge_per_min ?? 0, "waiting_charge_per_min");
        const perMinRate = parseFinite(payload.per_minute_rate ?? payload.in_transit_per_min_charge ?? 0, "per_minute_rate");
        const nightFlat = parseFinite(payload.night_surcharge_flat ?? 0, "night_surcharge_flat");
        if (baseFare < 0 || minDist < 0 || minFare < 0 || perKmRate < 0 || waitRate < 0 || perMinRate < 0 || nightFlat < 0) {
            throw createHttpError("Zone fare values must be non-negative", 400);
        }

        const res = await db.query(
            `INSERT INTO zone_fare_configs (
                zone_id, vehicle_type_code, base_fare, min_distance_km, min_fare,
                per_km_rate, waiting_charge_per_min, in_transit_per_min_charge, night_surcharge_flat
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             ON CONFLICT (zone_id, vehicle_type_code) DO UPDATE SET
                base_fare = EXCLUDED.base_fare,
                min_distance_km = EXCLUDED.min_distance_km,
                min_fare = EXCLUDED.min_fare,
                per_km_rate = EXCLUDED.per_km_rate,
                waiting_charge_per_min = EXCLUDED.waiting_charge_per_min,
                in_transit_per_min_charge = EXCLUDED.in_transit_per_min_charge,
                night_surcharge_flat = EXCLUDED.night_surcharge_flat
             RETURNING *`,
            [zoneId, code, round2(baseFare), round2(minDist), round2(minFare), round2(perKmRate), round2(waitRate), round2(perMinRate), round2(nightFlat)]
        );
        return {
            ...mapZoneFareRow(res.rows[0]),
            zone_name: zone.name,
            zone_city: zone.city
        };
    },

    async deleteZoneFare(id) {
        if (!isValidUuid(id)) throw createHttpError("Valid zone fare UUID is required", 400);
        const res = await db.query("DELETE FROM zone_fare_configs WHERE id = $1 RETURNING id", [normalizeUuid(id)]);
        if (!res.rows[0]) throw createHttpError("Zone fare override not found", 404);
        return true;
    },

    // --- Surge & Night Policy ---
    async getSurgeRules(client = db) {
        const res = await client.query("SELECT * FROM surge_pricing_rules ORDER BY updated_at DESC LIMIT 1");
        return mapSurgeRuleRow(res.rows[0]);
    },

    async upsertSurgeRules(payload = {}) {
        const existing = await this.getSurgeRules();
        const isEnabled = payload.is_enabled !== undefined ? Boolean(payload.is_enabled) : existing.is_enabled;
        const minRides = parseFinite(payload.min_rides_threshold ?? existing.min_rides_threshold, "min_rides_threshold");
        const ratio = parseFinite(payload.demand_driver_ratio ?? existing.demand_driver_ratio, "demand_driver_ratio");
        const minMult = parseFinite(payload.min_multiplier ?? existing.min_multiplier, "min_multiplier");
        const maxMult = parseFinite(payload.max_multiplier ?? existing.max_multiplier, "max_multiplier");
        const bonusShare = parseFinite(payload.driver_bonus_share_percent ?? existing.driver_bonus_share_percent, "driver_bonus_share_percent");
        const cooldown = parseFinite(payload.cooldown_seconds ?? existing.cooldown_seconds, "cooldown_seconds");

        const nightEnabled = payload.night_surcharge_enabled !== undefined ? Boolean(payload.night_surcharge_enabled) : existing.night_surcharge_enabled;
        const nightStart = parseFinite(payload.night_start_hour ?? existing.night_start_hour, "night_start_hour");
        const nightEnd = parseFinite(payload.night_end_hour ?? existing.night_end_hour, "night_end_hour");

        if (!Number.isInteger(minRides) || minRides < 1) {
            throw createHttpError("min_rides_threshold must be an integer >= 1", 400);
        }
        if (ratio <= 0 || minMult < 1 || maxMult < minMult) {
            throw createHttpError("Surge ratio must be > 0 and 1.0 <= min_multiplier <= max_multiplier", 400);
        }
        if (bonusShare < 0 || bonusShare > 100 || !Number.isInteger(cooldown) || cooldown < 0) {
            throw createHttpError("Invalid driver bonus share percentage or cooldown seconds", 400);
        }
        if (!Number.isInteger(nightStart) || nightStart < 0 || nightStart > 23 || !Number.isInteger(nightEnd) || nightEnd < 0 || nightEnd > 23) {
            throw createHttpError("Night hours must be integers between 0 and 23", 400);
        }

        if (existing.id) {
            const res = await db.query(
                `UPDATE surge_pricing_rules
                 SET is_enabled = $2,
                     min_rides_threshold = $3,
                     demand_driver_ratio = $4,
                     min_multiplier = $5,
                     max_multiplier = $6,
                     driver_bonus_share_percent = $7,
                     cooldown_seconds = $8,
                     night_surcharge_enabled = $9,
                     night_start_hour = $10,
                     night_end_hour = $11,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                 RETURNING *`,
                [existing.id, isEnabled, minRides, round2(ratio), round2(minMult), round2(maxMult), round2(bonusShare), cooldown, nightEnabled, nightStart, nightEnd]
            );
            return mapSurgeRuleRow(res.rows[0]);
        }

        const res = await db.query(
            `INSERT INTO surge_pricing_rules (
                is_enabled, min_rides_threshold, demand_driver_ratio,
                min_multiplier, max_multiplier, driver_bonus_share_percent, cooldown_seconds,
                night_surcharge_enabled, night_start_hour, night_end_hour
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             RETURNING *`,
            [isEnabled, minRides, round2(ratio), round2(minMult), round2(maxMult), round2(bonusShare), cooldown, nightEnabled, nightStart, nightEnd]
        );
        return mapSurgeRuleRow(res.rows[0]);
    },

    async computeDemandSurgeMultiplier({ zoneId = null, surgeRule }, client = db) {
        if (!surgeRule || !surgeRule.is_enabled) return 1.0;

        const windowSeconds = Math.max(60, Number(surgeRule.cooldown_seconds || 100));
        const res = await client.query(
            `SELECT COUNT(*)::int AS active_requests
             FROM rides
             WHERE service_type = 'cab'
               AND status = 'placed'
               AND created_at > (CURRENT_TIMESTAMP - ($1 * INTERVAL '1 second'))
               ${zoneId ? "AND zone_id = $2" : ""}`,
            zoneId ? [windowSeconds, normalizeUuid(zoneId)] : [windowSeconds]
        );
        const activeRequests = Number(res.rows[0]?.active_requests || 0);
        if (activeRequests < Number(surgeRule.min_rides_threshold || 2)) {
            return 1.0;
        }
        const scale = Math.min(1, (activeRequests - surgeRule.min_rides_threshold + 1) / Math.max(1, surgeRule.min_rides_threshold * 2));
        const raw = Number(surgeRule.min_multiplier) + scale * (Number(surgeRule.max_multiplier) - Number(surgeRule.min_multiplier));
        return round2(Math.min(Number(surgeRule.max_multiplier), Math.max(Number(surgeRule.min_multiplier), raw)));
    },

    // --- Cab Booking Details Snapshot ---
    async saveCabBookingDetails(rideId, details, client = db) {
        const res = await client.query(
            `INSERT INTO cab_booking_details (
                ride_id, zone_id, zone_name, pricing_source,
                recommended_fare, min_allowed_fare, surge_multiplier, night_surcharge_applied, fare_breakdown
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
             ON CONFLICT (ride_id) DO UPDATE SET
                zone_id = EXCLUDED.zone_id,
                zone_name = EXCLUDED.zone_name,
                pricing_source = EXCLUDED.pricing_source,
                recommended_fare = EXCLUDED.recommended_fare,
                min_allowed_fare = EXCLUDED.min_allowed_fare,
                surge_multiplier = EXCLUDED.surge_multiplier,
                night_surcharge_applied = EXCLUDED.night_surcharge_applied,
                fare_breakdown = EXCLUDED.fare_breakdown
             RETURNING *`,
            [
                normalizeUuid(rideId),
                details.zone_id || null,
                details.zone_name || null,
                details.pricing_source || "vehicle_default",
                details.recommended_fare != null ? round2(details.recommended_fare) : null,
                details.min_allowed_fare != null ? round2(details.min_allowed_fare) : null,
                round2(details.surge_multiplier || 1.0),
                round2(details.night_surcharge_applied || 0),
                details.fare_breakdown ? JSON.stringify(details.fare_breakdown) : null
            ]
        );
        return res.rows[0];
    },

    async getCabBookingDetails(rideId, client = db) {
        if (!isValidUuid(rideId)) return null;
        const res = await client.query("SELECT * FROM cab_booking_details WHERE ride_id = $1 LIMIT 1", [normalizeUuid(rideId)]);
        return res.rows[0] || null;
    },

    async getCabBookingDetailsByRideIds(rideIds = [], client = db) {
        const cleanIds = [...new Set((rideIds || []).filter(isValidUuid).map(normalizeUuid))];
        if (cleanIds.length === 0) return {};
        const res = await client.query(
            "SELECT * FROM cab_booking_details WHERE ride_id = ANY($1::uuid[])",
            [cleanIds]
        );
        const map = {};
        for (const row of res.rows) {
            map[row.ride_id] = row;
        }
        return map;
    }
};

module.exports = CabModel;
