const db = require("../config/db");

const ONLINE_PING_TTL_MINUTES = Math.max(1, Number(process.env.ONLINE_PING_TTL_MINUTES) || 15);

const LocationModel = {
    // High-frequency driver GPS ping UPSERT
    async upsertLocation({
        driver_user_id,
        vehicle_type_code,
        latitude,
        longitude,
        heading_degrees = 0.0,
        speed_kmh = 0.0,
        is_online = true,
        current_ride_id = null
    }) {
        const res = await db.query(
            `INSERT INTO driver_locations (
                driver_user_id, vehicle_type_code, latitude, longitude,
                geom, heading_degrees, speed_kmh, is_online, current_ride_id, last_ping_at
            ) VALUES (
                $1::uuid,
                COALESCE($2::varchar, (SELECT vehicle_type_code FROM driver_locations WHERE driver_user_id = $1::uuid), 'car'),
                $3::numeric,
                $4::numeric,
                ST_SetSRID(ST_MakePoint($4::double precision, $3::double precision), 4326),
                $5::numeric,
                $6::numeric,
                $7::boolean,
                $8::uuid,
                CURRENT_TIMESTAMP
            )
            ON CONFLICT (driver_user_id) DO UPDATE SET
                vehicle_type_code = COALESCE(EXCLUDED.vehicle_type_code, driver_locations.vehicle_type_code),
                latitude = EXCLUDED.latitude,
                longitude = EXCLUDED.longitude,
                geom = EXCLUDED.geom,
                heading_degrees = EXCLUDED.heading_degrees,
                speed_kmh = EXCLUDED.speed_kmh,
                is_online = EXCLUDED.is_online,
                current_ride_id = EXCLUDED.current_ride_id,
                last_ping_at = CURRENT_TIMESTAMP
            RETURNING *`,
            [driver_user_id, vehicle_type_code, latitude, longitude, heading_degrees, speed_kmh, is_online, current_ride_id]
        );
        return res.rows[0];
    },

    // PostGIS Spatial Proximity Search for Available Nearby Drivers
    async findNearbyDrivers({
        latitude,
        longitude,
        vehicle_type_code = null,
        radiusMeters,
        limit = 50,
        maxStaleMinutes = ONLINE_PING_TTL_MINUTES
    }) {
        let query = `
            SELECT driver_user_id, vehicle_type_code, latitude, longitude, heading_degrees, speed_kmh,
                   ST_Distance(geom::geography, ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography) AS distance_meters
            FROM driver_locations
            WHERE is_online = TRUE
              AND current_ride_id IS NULL
              AND last_ping_at >= NOW() - make_interval(mins => $4)
              AND ST_DWithin(geom::geography, ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography, $3)
        `;
        const params = [latitude, longitude, radiusMeters, maxStaleMinutes];

        if (vehicle_type_code) {
            params.push(vehicle_type_code);
            query += ` AND vehicle_type_code = $${params.length}`;
        }

        query += ` ORDER BY distance_meters ASC LIMIT $${params.length + 1}`;
        params.push(limit);

        const res = await db.query(query, params);
        return res.rows;
    },

    // Admin Dashboard Live Map (All active recently-pinged online drivers)
    async getOnlineDriversMap({ maxStaleMinutes = ONLINE_PING_TTL_MINUTES } = {}) {
        const res = await db.query(
            `SELECT driver_user_id, vehicle_type_code, latitude, longitude, heading_degrees, speed_kmh, current_ride_id, last_ping_at
             FROM driver_locations
             WHERE is_online = TRUE
               AND (
                   current_ride_id IS NOT NULL
                   OR last_ping_at >= NOW() - make_interval(mins => $1)
               )`,
            [maxStaleMinutes]
        );
        return res.rows;
    },

    async markDriversOffline(driverUserIds = []) {
        const ids = [...new Set((driverUserIds || []).map((id) => String(id || "").trim().toLowerCase()).filter(Boolean))];
        if (!ids.length) return 0;
        const res = await db.query(
            `UPDATE driver_locations
             SET is_online = FALSE
             WHERE driver_user_id = ANY($1::uuid[])
               AND is_online = TRUE`,
            [ids]
        );
        return res.rowCount || 0;
    },

    async getDriverLocation(driverUserId) {
        const res = await db.query(
            `SELECT driver_user_id, vehicle_type_code, latitude, longitude, heading_degrees, speed_kmh, is_online, current_ride_id, last_ping_at
             FROM driver_locations
             WHERE driver_user_id = $1::uuid
             LIMIT 1`,
            [driverUserId]
        );
        return res.rows[0] || null;
    },

    async setDriverOnlineState(driverUserId, isOnline) {
        const res = await db.query(
            `UPDATE driver_locations
             SET is_online = $2
             WHERE driver_user_id = $1::uuid
             RETURNING driver_user_id, is_online, last_ping_at`,
            [driverUserId, Boolean(isOnline)]
        );
        return res.rows[0] || null;
    },

    // Historical GPS Breadcrumbs during active trip
    async saveBreadcrumb({ ride_id, driver_user_id, latitude, longitude, speed_kmh }) {
        const res = await db.query(
            `INSERT INTO trip_gps_breadcrumbs (ride_id, driver_user_id, latitude, longitude, speed_kmh)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING *`,
            [ride_id, driver_user_id, latitude, longitude, speed_kmh]
        );
        return res.rows[0];
    },

    async getBreadcrumbs(rideId) {
        const res = await db.query(
            "SELECT * FROM trip_gps_breadcrumbs WHERE ride_id = $1 ORDER BY recorded_at ASC",
            [rideId]
        );
        return res.rows;
    }
};

module.exports = LocationModel;
