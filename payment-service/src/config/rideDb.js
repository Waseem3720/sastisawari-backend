const { Pool } = require("pg");
require("dotenv").config();

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const connectionString = String(process.env.RIDE_DATABASE_URL || "").trim();

let pool = null;
if (connectionString) {
    const useSsl = process.env.PGSSLMODE === "require" || connectionString.includes("sslmode=require");
    pool = new Pool({
        connectionString,
        ...(useSsl && { ssl: { rejectUnauthorized: false } }),
        max: 5,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 2000
    });

    pool.on("error", (err) => {
        console.error("Unexpected error on Ride PostgreSQL client", err);
    });
}

/**
 * Counts completed rides in the last 7 days meeting the minimum distance threshold
 * for each upline driver ID. Returns a Map<normalizedUserId, number>.
 */
async function getWeeklyQualifyingRideCounts(driverUserIds, { minRideDistanceKm = 0 } = {}) {
    const counts = new Map();
    if (!Array.isArray(driverUserIds) || driverUserIds.length === 0) {
        return counts;
    }

    const uniqueIds = [];
    const seen = new Set();
    for (const id of driverUserIds) {
        const normalized = typeof id === "string" ? id.trim().toLowerCase() : "";
        if (UUID_REGEX.test(normalized) && !seen.has(normalized)) {
            seen.add(normalized);
            uniqueIds.push(normalized);
        }
    }

    if (uniqueIds.length === 0) {
        return counts;
    }

    if (!pool) {
        console.warn("RIDE_DATABASE_URL is not configured; upline weekly ride qualification defaults to 0");
        return counts;
    }

    const minDistance = Number.isFinite(Number(minRideDistanceKm)) && Number(minRideDistanceKm) > 0
        ? Number(minRideDistanceKm)
        : 0;

    try {
        const res = await pool.query(
            `SELECT driver_user_id, COUNT(*)::int AS qualifying_rides
             FROM rides
             WHERE driver_user_id = ANY($1::uuid[])
               AND status = 'completed'
               AND COALESCE(completed_at, updated_at, created_at) >= (CURRENT_TIMESTAMP - INTERVAL '7 days')
               AND COALESCE(actual_distance_km, estimated_distance_km, 0) >= $2
             GROUP BY driver_user_id`,
            [uniqueIds, minDistance]
        );

        for (const row of res.rows) {
            if (row.driver_user_id) {
                counts.set(String(row.driver_user_id).trim().toLowerCase(), Number(row.qualifying_rides || 0));
            }
        }
        return counts;
    } catch (err) {
        console.warn("Failed to query Ride DB for MLM weekly ride qualification:", err.message);
        return counts;
    }
}

module.exports = {
    pool,
    getWeeklyQualifyingRideCounts
};
