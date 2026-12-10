const db = require("../config/db");
const paymentDb = require("../config/paymentDb");
const { normalizeUuid } = require("../utils/validation");

const RideModel = {
    async createRide({
        order_id,
        service_type,
        passenger_user_id,
        vehicle_type_code,
        pickup_address,
        pickup_latitude,
        pickup_longitude,
        destination_address,
        destination_latitude,
        destination_longitude,
        estimated_distance_km,
        estimated_duration_mins,
        passenger_proposed_fare,
        surge_multiplier = 1.00,
        ride_start_otp,
        auto_accept_enabled = false,
        zone_id = null
    }) {
        const res = await db.query(
            `INSERT INTO rides (
                order_id, service_type, passenger_user_id, vehicle_type_code,
                pickup_address, pickup_latitude, pickup_longitude,
                destination_address, destination_latitude, destination_longitude,
                estimated_distance_km, estimated_duration_mins,
                passenger_proposed_fare, surge_multiplier, ride_start_otp,
                auto_accept_enabled, zone_id, status
            ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, 'placed'
            ) RETURNING *`,
            [
                order_id, service_type, passenger_user_id, vehicle_type_code,
                pickup_address, pickup_latitude, pickup_longitude,
                destination_address, destination_latitude, destination_longitude,
                estimated_distance_km, estimated_duration_mins,
                passenger_proposed_fare, surge_multiplier, ride_start_otp,
                auto_accept_enabled, zone_id
            ]
        );
        return res.rows[0];
    },

    async findById(id) {
        const res = await db.query("SELECT * FROM rides WHERE id = $1", [id]);
        return res.rows[0] || null;
    },

    async countInFlightDriverRides(driverUserId, client = db) {
        const res = await client.query(
            `SELECT COUNT(*)::int AS active_count
             FROM rides
             WHERE driver_user_id = $1
               AND status IN ('accepted', 'arrived', 'ongoing')`,
            [driverUserId]
        );
        return Number(res.rows[0]?.active_count || 0);
    },

    async findByOrderId(orderId) {
        const res = await db.query("SELECT * FROM rides WHERE order_id = $1", [orderId]);
        return res.rows[0] || null;
    },

    async updateProposedFare(id, newFare) {
        const res = await db.query(
            `UPDATE rides 
             SET passenger_proposed_fare = $2, updated_at = CURRENT_TIMESTAMP 
             WHERE id = $1 AND status = 'placed'
             RETURNING *`,
            [id, newFare]
        );
        return res.rows[0] || null;
    },

    async assignDriverAndFare(rideId, driverUserId, agreedFare) {
        const res = await db.query(
            `UPDATE rides 
             SET driver_user_id = $2,
                 agreed_fare = $3,
                 status = 'accepted',
                 updated_at = CURRENT_TIMESTAMP 
             WHERE id = $1 AND status = 'placed'
             RETURNING *`,
            [rideId, driverUserId, agreedFare]
        );
        return res.rows[0] || null;
    },

    async markArrived(rideId, driverUserId) {
        const res = await db.query(
            `UPDATE rides 
             SET status = 'arrived', updated_at = CURRENT_TIMESTAMP 
             WHERE id = $1 AND driver_user_id = $2 AND status = 'accepted'
             RETURNING *`,
            [rideId, driverUserId]
        );
        return res.rows[0] || null;
    },

    async startRide(rideId, driverUserId, otpInput) {
        // Enforce OTP verification before transition to ongoing (DARR-3)
        const ride = await this.findById(rideId);
        if (!ride) throw new Error("Ride not found");
        if (ride.driver_user_id !== driverUserId) throw new Error("Unauthorized driver");
        if (ride.status !== "arrived") throw new Error("Cannot start ride before marking arrival");

        if (ride.ride_start_otp && ride.ride_start_otp !== otpInput) {
            throw new Error("Invalid Ride Start OTP code entered");
        }

        const res = await db.query(
            `UPDATE rides 
             SET status = 'ongoing', started_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP 
             WHERE id = $1 
             RETURNING *`,
            [rideId]
        );
        return res.rows[0];
    },

    async completeRide(rideId, driverUserId, { actual_distance_km, actual_duration_mins }) {
        const normalizedRideId = normalizeUuid(rideId);
        const normalizedDriverId = normalizeUuid(driverUserId);
        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            // Lock parent ride first (matching OfferModel lock order) to prevent deadlocks
            const lockRes = await client.query(
                "SELECT id, status, driver_user_id FROM rides WHERE id = $1 AND driver_user_id = $2 FOR UPDATE",
                [normalizedRideId, normalizedDriverId]
            );
            const current = lockRes.rows[0];
            if (!current || current.status !== "ongoing") {
                await client.query("ROLLBACK");
                return null;
            }

            // Coordinate with OfferModel.createOffer / OfferModel.acceptOffer so concurrent acceptances wait until subscription quota is updated
            await client.query(
                "SELECT pg_advisory_xact_lock(hashtext('driver_booking:' || $1::text))",
                [normalizedDriverId]
            );

            const res = await client.query(
                `UPDATE rides
                 SET status = 'completed',
                     actual_distance_km = COALESCE($3, actual_distance_km, estimated_distance_km),
                     actual_duration_mins = COALESCE($4, actual_duration_mins, estimated_duration_mins),
                     completed_at = CURRENT_TIMESTAMP,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1 AND driver_user_id = $2 AND status = 'ongoing'
                 RETURNING *`,
                [normalizedRideId, normalizedDriverId, actual_distance_km, actual_duration_mins]
            );
            const completed = res.rows[0] || null;
            if (!completed) {
                await client.query("ROLLBACK");
                return null;
            }

            // Consume 1 subscription booking immediately (in its own Payment DB txn) before releasing driver_booking lock
            try {
                await paymentDb.consumeRideSubscriptionBooking({
                    driverUserId: normalizedDriverId,
                    rideId: normalizedRideId
                });
            } catch (consumeErr) {
                // Allow trip completion in Ride DB; Issue 3 SettlementService records retry/failure and eligibility fails closed with 503 while Payment DB is down
                console.warn(`Immediate subscription booking consumption deferred for ride ${normalizedRideId}:`, consumeErr.message);
            }

            await client.query("COMMIT");
            return completed;
        } catch (err) {
            await client.query("ROLLBACK").catch(() => { });
            throw err;
        } finally {
            client.release();
        }
    },

    async cancelRideWithCleanup(rideId, { reason, cancelled_by }) {
        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            const lockRes = await client.query(
                "SELECT id, status FROM rides WHERE id = $1 FOR UPDATE",
                [rideId]
            );
            const current = lockRes.rows[0];
            if (!current || !["placed", "accepted", "arrived"].includes(current.status)) {
                await client.query("ROLLBACK");
                return null;
            }

            const res = await client.query(
                `UPDATE rides
                 SET status = 'cancelled',
                     cancellation_reason = $2,
                     cancelled_by = $3,
                     cancelled_at = CURRENT_TIMESTAMP,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                 RETURNING *`,
                [rideId, reason, cancelled_by]
            );

            await client.query(
                `UPDATE ride_offers
                 SET status = 'expired'
                 WHERE ride_id = $1 AND status = 'pending'`,
                [rideId]
            );

            await client.query("COMMIT");
            return {
                previous_status: current.status,
                ride: res.rows[0]
            };
        } catch (err) {
            await client.query("ROLLBACK");
            throw err;
        } finally {
            client.release();
        }
    },

    async cancelRide(rideId, { reason, cancelled_by }) {
        const result = await this.cancelRideWithCleanup(rideId, { reason, cancelled_by });
        return result ? result.ride : null;
    },

    async listActiveRequestsForDriver({
        vehicle_type_code = null,
        service_type = null,
        searchTimerSeconds = 120,
        limit = 20,
        offset = 0
    }) {
        let query = `
            SELECT r.id, r.order_id, r.service_type, r.passenger_user_id, r.driver_user_id,
                   r.vehicle_type_code, r.pickup_address, r.pickup_latitude, r.pickup_longitude,
                   r.destination_address, r.destination_latitude, r.destination_longitude,
                   r.estimated_distance_km, r.estimated_duration_mins,
                   r.passenger_proposed_fare, r.agreed_fare, r.surge_multiplier,
                   r.status, r.auto_accept_enabled, r.zone_id, r.created_at, r.updated_at,
                   (SELECT COUNT(*) FROM ride_offers ro WHERE ro.ride_id = r.id) as offers_count
            FROM rides r
            WHERE r.status = 'placed'
              AND r.created_at > (CURRENT_TIMESTAMP - ($1 * INTERVAL '1 second'))
        `;
        const params = [searchTimerSeconds];

        if (vehicle_type_code) {
            params.push(vehicle_type_code);
            query += ` AND r.vehicle_type_code = $${params.length}`;
        }

        if (service_type) {
            params.push(service_type);
            query += ` AND r.service_type = $${params.length}`;
        }

        query += ` ORDER BY r.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
        params.push(limit, offset);

        const res = await db.query(query, params);
        return res.rows;
    },

    async listUserRides(userId, role = "passenger", { limit = 20, offset = 0, status = null }) {
        const field = role === "driver" ? "driver_user_id" : "passenger_user_id";
        let query = `SELECT * FROM rides WHERE ${field} = $1`;
        const params = [userId];

        if (status) {
            params.push(status);
            query += ` AND status = $${params.length}`;
        }

        query += ` ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
        params.push(limit, offset);

        const res = await db.query(query, params);
        return res.rows;
    },

    async listAllRidesAdmin({ service_type = null, status = null, limit = 20, offset = 0 }) {
        let query = "SELECT * FROM rides WHERE 1=1";
        const params = [];

        if (service_type) {
            params.push(service_type);
            query += ` AND service_type = $${params.length}`;
        }

        if (status) {
            params.push(status);
            query += ` AND status = $${params.length}`;
        }

        query += ` ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
        params.push(limit, offset);

        const res = await db.query(query, params);
        return res.rows;
    }
};

module.exports = RideModel;
