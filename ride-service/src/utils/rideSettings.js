const db = require("../config/db");

async function requireRideSettings() {
    const res = await db.query(
        "SELECT offer_timeout_seconds, search_timer_seconds FROM ride_settings ORDER BY updated_at DESC LIMIT 1"
    );
    const row = res.rows[0];
    const offerTimeoutSeconds = row ? Number(row.offer_timeout_seconds) : 0;
    const searchTimerSeconds = row ? Number(row.search_timer_seconds) : 0;

    if (!Number.isInteger(offerTimeoutSeconds) || offerTimeoutSeconds <= 0 || !Number.isInteger(searchTimerSeconds) || searchTimerSeconds <= 0) {
        const err = new Error("Ride timing settings (offer_timeout_seconds, search_timer_seconds) are not configured in Dashboard Settings.");
        err.statusCode = 503;
        throw err;
    }

    return { offerTimeoutSeconds, searchTimerSeconds };
}

module.exports = { requireRideSettings };
