const { Pool } = require("pg");
require("dotenv").config();

const connectionString = process.env.IDENTITY_DATABASE_URL || "";

let pool = null;
if (connectionString) {
    const useSsl = process.env.PGSSLMODE === "require" || connectionString.includes("sslmode=require");
    pool = new Pool({
        connectionString,
        ...(useSsl && { ssl: { rejectUnauthorized: false } }),
        max: 10,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 2000
    });

    pool.on("error", (err) => {
        console.error("Unexpected error on Identity PostgreSQL client", err);
    });
}

function parseMlmNegativeThreshold(rawValue) {
    if (rawValue === undefined) {
        return { valid: true, value: 0 };
    }
    if (rawValue === null || typeof rawValue === "boolean" || typeof rawValue === "object") {
        return { valid: false, value: null };
    }
    if (typeof rawValue === "string" && rawValue.trim() === "") {
        return { valid: false, value: null };
    }
    const parsed = Number(rawValue);
    if (!Number.isFinite(parsed) || parsed < 0) {
        return { valid: false, value: null };
    }
    return { valid: true, value: parsed };
}

async function getIncentiveDistributionContext(driverUserId) {
    if (!pool) return null;

    let settingRes;
    try {
        settingRes = await pool.query(
            "SELECT value FROM dashboard_settings WHERE key = 'sasti-sawari-driver-incentive' LIMIT 1"
        );
    } catch (err) {
        if (["3D000", "42P01", "ECONNREFUSED"].includes(err.code)) {
            return null;
        }
        throw err;
    }
    const incentiveSettings = settingRes.rows[0]?.value || {};
    if (!incentiveSettings.enabled) {
        return { enabled: false };
    }

    const levelsRes = await pool.query(
        "SELECT data FROM dashboard_resources WHERE resource_type = 'incentives/levels' ORDER BY created_at ASC"
    );
    const levels = levelsRes.rows.map((r) => r.data);
    const maxLevels = Math.max(1, parseInt(incentiveSettings.maxLevels, 10) || 20);
    const parsedMinWeekly = parseInt(incentiveSettings.minWeeklyRides, 10);
    const minWeeklyRides = Number.isInteger(parsedMinWeekly) && parsedMinWeekly > 0 ? parsedMinWeekly : 0;
    const parsedMinDistance = Number(incentiveSettings.minRideDistance);
    const minRideDistance = Number.isFinite(parsedMinDistance) && parsedMinDistance > 0 ? parsedMinDistance : 0;

    const rawDailyFee = incentiveSettings.dailyFee;
    const parsedDailyFee = rawDailyFee === "" || rawDailyFee == null ? NaN : Number(rawDailyFee);
    const dailyFee = Number.isFinite(parsedDailyFee) && parsedDailyFee > 0 ? parsedDailyFee : 0;

    const rawDuration = incentiveSettings.duration;
    const parsedDuration = rawDuration === "" || rawDuration == null ? NaN : Number(rawDuration);
    const referenceDurationHours = Number.isFinite(parsedDuration) && parsedDuration > 0 ? parsedDuration : 0;

    const thresholdCheck = parseMlmNegativeThreshold(incentiveSettings.negativeThreshold);

    const buyerRes = await pool.query(
        "SELECT id, referred_by_user_id FROM users WHERE id = $1 LIMIT 1",
        [driverUserId]
    );
    const buyer = buyerRes.rows[0] || null;
    let referrer = null;
    if (buyer?.referred_by_user_id) {
        const refRes = await pool.query(
            "SELECT id, primary_role FROM users WHERE id = $1 LIMIT 1",
            [buyer.referred_by_user_id]
        );
        referrer = refRes.rows[0] || null;
    }

    const uplinesRes = await pool.query(
        `SELECT drt.ancestor_driver_id, drt.depth
         FROM driver_referral_tree drt
         JOIN users u ON drt.ancestor_driver_id = u.id
         WHERE drt.descendant_driver_id = $1
           AND drt.depth <= $2
           AND u.primary_role = 'driver'
         ORDER BY drt.depth ASC`,
        [driverUserId, maxLevels]
    );

    return {
        enabled: true,
        maxLevels,
        minWeeklyRides,
        minRideDistance,
        dailyFee,
        referenceDurationHours,
        negativeThreshold: thresholdCheck.value,
        negativeThresholdValid: thresholdCheck.valid,
        levels,
        uplines: uplinesRes.rows,
        referrer
    };
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createIdentityError(message, statusCode = 503) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

/**
 * Authoritatively resolves whether a user is currently an approved driver
 * (users.is_driver_verified === TRUE) so wallet thresholds never guess from stale
 * wallets.user_type or unverified JWT primary_role.
 */
async function getAuthoritativeWalletRole(userId) {
    const normalizedId = String(userId || "").trim().toLowerCase();
    if (!UUID_REGEX.test(normalizedId)) {
        throw createIdentityError("Valid user UUID is required to resolve wallet role", 400);
    }
    if (!pool) {
        throw createIdentityError(
            "IDENTITY_DATABASE_URL is not configured; cannot verify driver verification status for wallet threshold",
            503
        );
    }

    let res;
    try {
        res = await pool.query(
            `SELECT id, is_driver_verified
             FROM users
             WHERE id = $1
             LIMIT 1`,
            [normalizedId]
        );
    } catch (err) {
        throw createIdentityError(
            `Unable to verify user verification status from Identity DB: ${err.message}`,
            503
        );
    }

    const row = res.rows[0];
    if (!row) {
        throw createIdentityError("User account not found in Identity DB; cannot initialize wallet", 404);
    }

    return row.is_driver_verified === true ? "driver" : "passenger";
}

/**
 * Fetches all verified driver user IDs authoritatively from Identity DB.
 * Throws HTTP 503 if Identity DB is unavailable so callers never silently reconcile
 * using stale wallets.user_type.
 */
async function getVerifiedDriverUserIds() {
    if (!pool) {
        throw createIdentityError(
            "IDENTITY_DATABASE_URL is not configured; cannot retrieve authoritative driver verification statuses",
            503
        );
    }

    try {
        const res = await pool.query(
            "SELECT id FROM users WHERE is_driver_verified = TRUE"
        );
        return res.rows
            .map((r) => String(r.id || "").trim().toLowerCase())
            .filter((id) => UUID_REGEX.test(id));
    } catch (err) {
        throw createIdentityError(
            `Unable to fetch verified drivers from Identity DB: ${err.message}`,
            503
        );
    }
}

/**
 * Batch-fetches basic user identity fields (full_name, phone_number, email)
 * for admin subscription history enrichment. Never fails the caller on DB errors.
 */
async function findDriverUsersByIds(userIds) {
    const usersById = {};
    if (!pool || !Array.isArray(userIds) || userIds.length === 0) {
        return usersById;
    }

    const uniqueIds = [];
    const seen = new Set();
    for (const id of userIds) {
        const normalized = typeof id === "string" ? id.trim().toLowerCase() : "";
        if (UUID_REGEX.test(normalized) && !seen.has(normalized)) {
            seen.add(normalized);
            uniqueIds.push(normalized);
        }
    }

    if (uniqueIds.length === 0) {
        return usersById;
    }

    try {
        const res = await pool.query(
            `SELECT id, full_name, phone_number, email
             FROM users
             WHERE id = ANY($1::uuid[])`,
            [uniqueIds]
        );
        for (const row of res.rows) {
            if (row.id) {
                usersById[String(row.id).trim().toLowerCase()] = row;
            }
        }
        return usersById;
    } catch (err) {
        console.warn("Failed to fetch driver user details from Identity DB:", err.message);
        return usersById;
    }
}

module.exports = {
    pool,
    parseMlmNegativeThreshold,
    getIncentiveDistributionContext,
    getAuthoritativeWalletRole,
    getVerifiedDriverUserIds,
    findDriverUsersByIds
};
