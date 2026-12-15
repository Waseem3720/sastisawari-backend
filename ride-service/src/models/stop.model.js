const db = require("../config/db");

const StopModel = {
    async addStops(rideId, stops = [], client = db) {
        if (!stops || stops.length === 0) return [];

        const inserted = [];
        for (let i = 0; i < stops.length; i++) {
            const stop = stops[i];
            const res = await client.query(
                `INSERT INTO ride_stops (ride_id, stop_order, address, latitude, longitude)
                 VALUES ($1, $2, $3, $4, $5)
                 RETURNING *`,
                [rideId, i + 1, stop.address, stop.latitude, stop.longitude]
            );
            inserted.push(res.rows[0]);
        }
        return inserted;
    },

    async getStops(rideId) {
        const res = await db.query(
            "SELECT * FROM ride_stops WHERE ride_id = $1 ORDER BY stop_order ASC",
            [rideId]
        );
        return res.rows;
    },

    async markArrived(stopId) {
        const res = await db.query(
            "UPDATE ride_stops SET arrived_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *",
            [stopId]
        );
        return res.rows[0] || null;
    }
};

module.exports = StopModel;
