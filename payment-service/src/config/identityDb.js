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
        levels,
        uplines: uplinesRes.rows,
        referrer
    };
}

module.exports = {
    pool,
    getIncentiveDistributionContext
};
