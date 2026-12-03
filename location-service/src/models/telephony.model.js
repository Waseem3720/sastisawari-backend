const db = require("../config/db");

const TelephonyModel = {
    async createMaskedSession({
        ride_id,
        virtual_proxy_number,
        passenger_phone,
        driver_phone,
        provider_session_id = null,
        expires_at
    }) {
        const res = await db.query(
            `INSERT INTO masked_call_sessions (
                ride_id, virtual_proxy_number, passenger_phone, driver_phone, provider_session_id, expires_at
            ) VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (ride_id) DO UPDATE SET
                virtual_proxy_number = EXCLUDED.virtual_proxy_number,
                passenger_phone = EXCLUDED.passenger_phone,
                driver_phone = EXCLUDED.driver_phone,
                provider_session_id = COALESCE(EXCLUDED.provider_session_id, masked_call_sessions.provider_session_id),
                expires_at = EXCLUDED.expires_at
            RETURNING *`,
            [ride_id, virtual_proxy_number, passenger_phone, driver_phone, provider_session_id, expires_at]
        );
        return res.rows[0];
    },

    async getMaskedSession(rideId) {
        const res = await db.query(
            "SELECT * FROM masked_call_sessions WHERE ride_id = $1 AND expires_at > CURRENT_TIMESTAMP",
            [rideId]
        );
        return res.rows[0] || null;
    },

    async findActiveSessionForVoiceBridge(virtualProxyNumber, callerPhone) {
        const res = await db.query(
            `SELECT * FROM masked_call_sessions
             WHERE virtual_proxy_number = $1
               AND expires_at > CURRENT_TIMESTAMP
               AND ($2 = passenger_phone OR $2 = driver_phone)
             ORDER BY created_at DESC
             LIMIT 1`,
            [virtualProxyNumber, callerPhone]
        );
        return res.rows[0] || null;
    },

    async expireMaskedSession(rideId) {
        await db.query(
            "UPDATE masked_call_sessions SET expires_at = CURRENT_TIMESTAMP WHERE ride_id = $1 AND expires_at > CURRENT_TIMESTAMP",
            [rideId]
        );
    }
};

module.exports = TelephonyModel;
