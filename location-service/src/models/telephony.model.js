const db = require("../config/db");

const TelephonyModel = {
    async createMaskedSession({ ride_id, virtual_proxy_number, passenger_phone, driver_phone, expires_at }) {
        const res = await db.query(
            `INSERT INTO masked_call_sessions (
                ride_id, virtual_proxy_number, passenger_phone, driver_phone, expires_at
            ) VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (ride_id) DO UPDATE SET
                expires_at = EXCLUDED.expires_at
            RETURNING *`,
            [ride_id, virtual_proxy_number, passenger_phone, driver_phone, expires_at]
        );
        return res.rows[0];
    },

    async getMaskedSession(rideId) {
        const res = await db.query(
            "SELECT * FROM masked_call_sessions WHERE ride_id = $1 AND expires_at > CURRENT_TIMESTAMP",
            [rideId]
        );
        return res.rows[0] || null;
    }
};

module.exports = TelephonyModel;
