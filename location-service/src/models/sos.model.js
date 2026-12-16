const db = require("../config/db");

const SOSModel = {
    // High-priority Emergency SOS Creation
    async createAlert({
        booking_id,
        caller_user_id,
        caller_role = "passenger",
        sos_type = "accident",
        latitude,
        longitude
    }) {
        const google_maps_url = `https://www.google.com/maps?q=${latitude},${longitude}`;

        const res = await db.query(
            `INSERT INTO sos_alerts (
                booking_id, caller_user_id, caller_role, sos_type,
                latitude, longitude, geom, google_maps_url, status
            ) VALUES (
                $1, $2, $3, $4,
                $5::numeric, $6::numeric, ST_SetSRID(ST_MakePoint($6::double precision, $5::double precision), 4326),
                $7, 'pending'
            ) RETURNING *`,
            [booking_id, caller_user_id, caller_role, sos_type, latitude, longitude, google_maps_url]
        );
        return res.rows[0];
    },

    async getActiveAlertsAdmin({ status = null, limit = 20, offset = 0 }) {
        let query = "SELECT * FROM sos_alerts WHERE 1=1";
        const params = [];

        if (status) {
            params.push(status);
            query += ` AND status = $${params.length}`;
        }

        query += ` ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
        params.push(limit, offset);

        const res = await db.query(query, params);
        return res.rows;
    },

    async updateAlertStatus(id, { status, police_notified = false, resolution_notes = null, adminId = null }) {
        const res = await db.query(
            `UPDATE sos_alerts
             SET status = $2,
                 police_notified = COALESCE($3, police_notified),
                 resolution_notes = COALESCE($4, resolution_notes),
                 handled_by_admin_id = COALESCE($5, handled_by_admin_id),
                 resolved_at = CASE WHEN $2 IN ('resolved', 'cancelled') THEN CURRENT_TIMESTAMP ELSE resolved_at END
             WHERE id = $1
             RETURNING *`,
            [id, status, police_notified, resolution_notes, adminId]
        );
        return res.rows[0] || null;
    }
};

module.exports = SOSModel;
