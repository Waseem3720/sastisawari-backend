const { Pool } = require("pg");
require("dotenv").config();
const { isValidUuid, normalizeUuid } = require("../utils/validation");

const connectionString = process.env.IDENTITY_DATABASE_URL;
if (!connectionString) {
    throw new Error("IDENTITY_DATABASE_URL must be configured in environment variables");
}

const identityPool = new Pool({
    connectionString,
    ...(connectionString.includes("sslmode=require") && { ssl: { rejectUnauthorized: false } }),
    max: 5,
    connectionTimeoutMillis: 2000
});

identityPool.on("error", (err) => {
    console.error("Unexpected error on idle identityPool client", err);
});

/**
 * Checks the authoritative Identity DB state for a driver account so stale JWTs
 * cannot bypass suspension, role changes, or admin KYC approval gates.
 */
async function findDriverEligibility(userId) {
    const res = await identityPool.query(
        `SELECT u.id, u.status, u.primary_role, u.is_driver_verified,
                dp.id AS driver_profile_id, dp.approval_status
         FROM users u
         LEFT JOIN driver_profiles dp ON dp.user_id = u.id
         WHERE u.id = $1
         LIMIT 1`,
        [userId]
    );
    return res.rows[0] || null;
}

function mapDriverSummaryRow(row) {
    if (!row) return null;

    const driver = {
        id: row.user_id,
        full_name: row.full_name || null,
        avatar_url: row.avatar_url || null,
        rating_avg: row.rating_avg != null ? Number(row.rating_avg) : null,
        total_trips_completed: row.total_trips_completed != null ? Number(row.total_trips_completed) : 0,
        is_driver_verified: Boolean(row.is_driver_verified),
        driver_tier: row.driver_tier || null,
        acceptance_rate: row.acceptance_rate != null ? Number(row.acceptance_rate) : null,
        cancellation_rate: row.cancellation_rate != null ? Number(row.cancellation_rate) : null,
        approval_status: row.approval_status || null
    };

    const vehicle = row.vehicle_id ? {
        id: row.vehicle_id,
        vehicle_type_id: row.vehicle_type_id || null,
        vehicle_type_code: row.vehicle_type_code || null,
        vehicle_type_title: row.vehicle_type_title || null,
        seating_capacity: row.seating_capacity != null ? Number(row.seating_capacity) : null,
        icon_url: row.vehicle_icon_url || null,
        brand_id: row.brand_id || null,
        brand_name: row.brand_name || null,
        brand_logo_url: row.brand_logo_url || null,
        model_id: row.model_id || null,
        model_name: row.model_name || null,
        engine_capacity_cc: row.engine_capacity_cc != null ? Number(row.engine_capacity_cc) : null,
        license_plate: row.license_plate || null,
        color: row.vehicle_color || null,
        model_year: row.vehicle_model_year != null ? Number(row.vehicle_model_year) : null
    } : null;

    return { driver, vehicle };
}

/**
 * Batch-fetches public driver profile and active vehicle details by user IDs.
 * Degrades gracefully to an empty map if the secondary Identity DB lookup fails.
 */
async function findDriversSummaryByUserIds(userIds) {
    if (!identityPool || !Array.isArray(userIds) || userIds.length === 0) {
        return {};
    }

    const uniqueIds = [];
    const seen = new Set();
    for (const id of userIds) {
        if (!isValidUuid(id)) continue;
        const normalized = normalizeUuid(id);
        if (!seen.has(normalized)) {
            seen.add(normalized);
            uniqueIds.push(normalized);
        }
    }

    if (uniqueIds.length === 0) {
        return {};
    }

    try {
        const res = await identityPool.query(
            `SELECT DISTINCT ON (u.id)
                    u.id AS user_id,
                    u.full_name,
                    u.avatar_url,
                    u.rating_avg,
                    u.total_trips_completed,
                    u.is_driver_verified,
                    dp.driver_tier,
                    dp.acceptance_rate,
                    dp.cancellation_rate,
                    dp.approval_status,
                    dv.id AS vehicle_id,
                    dv.license_plate,
                    dv.color AS vehicle_color,
                    dv.model_year AS vehicle_model_year,
                    vt.id AS vehicle_type_id,
                    vt.code AS vehicle_type_code,
                    vt.title AS vehicle_type_title,
                    vt.seating_capacity,
                    vt.icon_url AS vehicle_icon_url,
                    vb.id AS brand_id,
                    vb.name AS brand_name,
                    vb.logo_url AS brand_logo_url,
                    vm.id AS model_id,
                    vm.name AS model_name,
                    vm.engine_capacity_cc
             FROM users u
             LEFT JOIN driver_profiles dp ON dp.user_id = u.id
             LEFT JOIN driver_vehicles dv ON dv.driver_profile_id = dp.id AND dv.is_active_vehicle = TRUE
             LEFT JOIN vehicle_types vt ON vt.id = dv.vehicle_type_id
             LEFT JOIN vehicle_brands vb ON vb.id = dv.brand_id
             LEFT JOIN vehicle_models vm ON vm.id = dv.model_id
             WHERE u.id = ANY($1::uuid[])
             ORDER BY u.id, dv.updated_at DESC NULLS LAST`,
            [uniqueIds]
        );

        const summaryMap = {};
        for (const row of res.rows) {
            summaryMap[normalizeUuid(row.user_id)] = mapDriverSummaryRow(row);
        }
        return summaryMap;
    } catch (err) {
        console.warn("Failed to enrich driver summaries from Identity DB:", err.message);
        return {};
    }
}

async function getDriverSummary(userId) {
    if (!isValidUuid(userId)) return null;
    const normalized = normalizeUuid(userId);
    const map = await findDriversSummaryByUserIds([normalized]);
    return map[normalized] || null;
}

/**
 * Attaches `driver` and `vehicle` summaries to records containing `driver_user_id`.
 */
async function attachDriverSummaries(records) {
    if (!Array.isArray(records) || records.length === 0) {
        return Array.isArray(records) ? [] : records;
    }

    const summaryMap = await findDriversSummaryByUserIds(records.map((item) => item?.driver_user_id));
    return records.map((item) => {
        if (!item) return item;
        const key = item.driver_user_id ? normalizeUuid(item.driver_user_id) : "";
        const summary = key ? summaryMap[key] : null;
        return {
            ...item,
            driver: summary ? summary.driver : null,
            vehicle: summary ? summary.vehicle : null
        };
    });
}

async function findUsersContactsByIds(userIds) {
    const map = {};
    if (!identityPool || !Array.isArray(userIds) || userIds.length === 0) {
        return map;
    }

    const uniqueIds = [];
    const seen = new Set();
    for (const id of userIds) {
        if (!isValidUuid(id)) continue;
        const normalized = normalizeUuid(id);
        if (!seen.has(normalized)) {
            seen.add(normalized);
            uniqueIds.push(normalized);
        }
    }

    if (uniqueIds.length === 0) return map;

    try {
        const res = await identityPool.query(
            `SELECT id, full_name, phone_number, email
             FROM users
             WHERE id = ANY($1::uuid[])`,
            [uniqueIds]
        );
        for (const row of res.rows) {
            if (row.id) {
                map[normalizeUuid(row.id)] = row;
            }
        }
        return map;
    } catch (err) {
        console.warn("Failed to fetch user contacts from Identity DB:", err.message);
        return map;
    }
}

async function findVehicleTypeByCode(code) {
    if (!identityPool) {
        const err = new Error("IDENTITY_DATABASE_URL is not configured; cannot validate vehicle type");
        err.statusCode = 503;
        throw err;
    }
    const cleanCode = String(code || "").trim().toLowerCase();
    if (!cleanCode) return null;
    try {
        const res = await identityPool.query(
            `SELECT id, code, title, seating_capacity, luggage_capacity_bags, max_weight_kg, is_active
             FROM vehicle_types
             WHERE LOWER(TRIM(code)) = $1
             LIMIT 1`,
            [cleanCode]
        );
        return res.rows[0] || null;
    } catch (err) {
        const wrapped = new Error(`Unable to verify vehicle type from Identity DB: ${err.message}`);
        wrapped.statusCode = 503;
        throw wrapped;
    }
}

async function findDriverActiveVehicle(userId) {
    if (!identityPool) {
        const err = new Error("IDENTITY_DATABASE_URL is not configured; cannot verify driver vehicle");
        err.statusCode = 503;
        throw err;
    }
    if (!isValidUuid(userId)) return null;
    try {
        const res = await identityPool.query(
            `SELECT dv.id,
                    dv.vehicle_type_id,
                    vt.code AS vehicle_type_code,
                    vt.title AS vehicle_type_title,
                    vt.seating_capacity,
                    vt.max_weight_kg,
                    vt.luggage_capacity_bags,
                    vt.is_active AS vehicle_type_active
             FROM driver_profiles dp
             JOIN driver_vehicles dv ON dv.driver_profile_id = dp.id AND dv.is_active_vehicle = TRUE
             JOIN vehicle_types vt ON vt.id = dv.vehicle_type_id
             WHERE dp.user_id = $1
             ORDER BY dv.updated_at DESC NULLS LAST
             LIMIT 1`,
            [normalizeUuid(userId)]
        );
        return res.rows[0] || null;
    } catch (err) {
        const wrapped = new Error(`Unable to verify driver active vehicle from Identity DB: ${err.message}`);
        wrapped.statusCode = 503;
        throw wrapped;
    }
}

module.exports = {
    pool: identityPool,
    query: (text, params) => identityPool.query(text, params),
    findDriverEligibility,
    findDriversSummaryByUserIds,
    getDriverSummary,
    attachDriverSummaries,
    findUsersContactsByIds,
    findVehicleTypeByCode,
    findDriverActiveVehicle
};
