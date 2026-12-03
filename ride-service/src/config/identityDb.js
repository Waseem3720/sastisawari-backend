const { Pool } = require("pg");
require("dotenv").config();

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

module.exports = {
    pool: identityPool,
    query: (text, params) => identityPool.query(text, params),
    findDriverEligibility
};
