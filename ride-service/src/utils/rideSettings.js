const db = require("../config/db");

let rideSettingsColsEnsured = false;
async function ensureRideSettingsColumns() {
    if (rideSettingsColsEnsured) return;
    rideSettingsColsEnsured = true;
    try {
        await db.query("ALTER TABLE ride_settings ADD COLUMN IF NOT EXISTS driver_search_radius_km NUMERIC(8, 2) DEFAULT 0.00");
        await db.query("ALTER TABLE ride_settings ADD COLUMN IF NOT EXISTS min_accept_amount NUMERIC(10, 2) DEFAULT 0.00");
        await db.query("ALTER TABLE ride_settings ADD COLUMN IF NOT EXISTS min_bid_below_zone_percent NUMERIC(5, 2) DEFAULT 0.00");
        await db.query("ALTER TABLE ride_settings ADD COLUMN IF NOT EXISTS require_document_verification BOOLEAN DEFAULT TRUE");
        await db.query("ALTER TABLE ride_settings ADD COLUMN IF NOT EXISTS auto_approve_drivers BOOLEAN DEFAULT FALSE");
    } catch {
        // Ignore in mocked unit test runs
    }
}

async function requireRideSettings() {
    await ensureRideSettingsColumns();
    const res = await db.query(
        `SELECT offer_timeout_seconds, search_timer_seconds,
                driver_search_radius_km, min_accept_amount, min_bid_below_zone_percent,
                require_document_verification, auto_approve_drivers
         FROM ride_settings ORDER BY updated_at DESC LIMIT 1`
    );
    const row = res.rows[0];
    const offerTimeoutSeconds = row ? Number(row.offer_timeout_seconds) : 0;
    const searchTimerSeconds = row ? Number(row.search_timer_seconds) : 0;

    if (!Number.isInteger(offerTimeoutSeconds) || offerTimeoutSeconds <= 0 || !Number.isInteger(searchTimerSeconds) || searchTimerSeconds <= 0) {
        const err = new Error("Ride timing settings (offer_timeout_seconds, search_timer_seconds) are not configured in Dashboard Settings.");
        err.statusCode = 503;
        throw err;
    }

    return {
        offerTimeoutSeconds,
        searchTimerSeconds,
        driverSearchRadiusKm: Number(row.driver_search_radius_km || 0),
        minAcceptAmount: Number(row.min_accept_amount || 0),
        minBidBelowZonePercent: Number(row.min_bid_below_zone_percent || 0),
        requireDocumentVerification: row.require_document_verification !== false,
        autoApproveDrivers: Boolean(row.auto_approve_drivers)
    };
}

module.exports = { requireRideSettings, ensureRideSettingsColumns };
