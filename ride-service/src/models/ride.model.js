const db = require("../config/db");
const paymentDb = require("../config/paymentDb");
const IntercityModel = require("./intercity.model");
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
        zone_id = null,
        scheduled_pickup_at = null,
        idempotency_key = null,
        payment_method = "cash",
        payment_status = "pending"
    }, client = db) {
        const res = await client.query(
            `INSERT INTO rides (
                order_id, service_type, passenger_user_id, vehicle_type_code,
                pickup_address, pickup_latitude, pickup_longitude,
                destination_address, destination_latitude, destination_longitude,
                estimated_distance_km, estimated_duration_mins,
                passenger_proposed_fare, surge_multiplier, ride_start_otp,
                auto_accept_enabled, zone_id, scheduled_pickup_at, idempotency_key,
                payment_method, payment_status, status
            ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, 'placed'
            ) RETURNING *`,
            [
                order_id, service_type, passenger_user_id, vehicle_type_code,
                pickup_address, pickup_latitude, pickup_longitude,
                destination_address, destination_latitude, destination_longitude,
                estimated_distance_km, estimated_duration_mins,
                passenger_proposed_fare, surge_multiplier, ride_start_otp,
                auto_accept_enabled, zone_id, scheduled_pickup_at, idempotency_key,
                payment_method, payment_status
            ]
        );
        return res.rows[0];
    },

    async findByPassengerIdempotencyKey(passengerUserId, idempotencyKey, client = db) {
        if (!passengerUserId || !idempotencyKey) return null;
        const res = await client.query(
            "SELECT * FROM rides WHERE passenger_user_id = $1 AND idempotency_key = $2 LIMIT 1",
            [normalizeUuid(passengerUserId), String(idempotencyKey).trim()]
        );
        return res.rows[0] || null;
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
                "SELECT id, status, service_type FROM rides WHERE id = $1 FOR UPDATE",
                [rideId]
            );
            const current = lockRes.rows[0];
            if (!current || !["placed", "accepted", "arrived"].includes(current.status)) {
                await client.query("ROLLBACK");
                return null;
            }

            if (current.service_type === "city_to_city") {
                await IntercityModel.releaseSharedSeatsForRideInTx(client, rideId);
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
                   r.status, r.auto_accept_enabled, r.zone_id, r.scheduled_pickup_at,
                   r.created_at, r.updated_at,
                   (SELECT COUNT(*) FROM ride_offers ro WHERE ro.ride_id = r.id) as offers_count,
                   CASE WHEN r.service_type = 'city_to_city' AND c2c.ride_id IS NOT NULL THEN
                       jsonb_build_object(
                           'ride_type', c2c.ride_type,
                           'travel_date', c2c.travel_date,
                           'departure_time_window', c2c.departure_time_window,
                           'vehicle_class', c2c.vehicle_class,
                           'seats_requested', c2c.seats_requested,
                           'seats_total_available', c2c.seats_total_available,
                           'seats_reserved', c2c.seats_reserved,
                           'seats_remaining', c2c.seats_remaining,
                           'seat_reservation_status', c2c.seat_reservation_status,
                           'price_per_seat', c2c.price_per_seat,
                           'luggage_bags_count', c2c.luggage_bags_count,
                           'full_ac_requested', c2c.full_ac_requested,
                           'toll_tax_included', c2c.toll_tax_included,
                           'motorway_only', c2c.motorway_only,
                           'notes_for_driver', c2c.notes_for_driver,
                           'origin_city_id', c2c.origin_city_id,
                           'origin_city_name', oc.name,
                           'destination_city_id', c2c.destination_city_id,
                           'destination_city_name', dc.name,
                           'corridor_id', c2c.corridor_id,
                           'pricing_source', c2c.pricing_source,
                           'estimated_fare_total', c2c.estimated_fare_total,
                           'toll_mode', c2c.toll_mode,
                           'toll_amount', c2c.toll_amount,
                           'toll_included_in_fare', c2c.toll_included_in_fare,
                           'fare_breakdown', c2c.fare_breakdown,
                           'scheduled_pickup_at', r.scheduled_pickup_at
                       )
                   ELSE NULL END AS intercity_details,
                   CASE WHEN r.service_type = 'parcel' AND pbd.ride_id IS NOT NULL THEN
                       jsonb_build_object(
                           'sender_name', pbd.sender_name,
                           'sender_phone_masked', pbd.sender_phone_masked,
                           'receiver_name', pbd.receiver_name,
                           'receiver_phone_masked', pbd.receiver_phone_masked,
                           'delivery_mode', pbd.delivery_mode,
                           'weight_tier', pbd.weight_tier,
                           'weight_kg', pbd.weight_kg,
                           'dimensions_cm', pbd.dimensions_cm,
                           'item_category', pbd.item_category,
                           'parcel_description', pbd.parcel_description,
                           'is_fragile', pbd.is_fragile,
                           'declared_value', pbd.declared_value,
                           'insurance_requested', pbd.insurance_requested,
                           'delivery_instructions', pbd.delivery_instructions,
                           'receiver_pays', pbd.receiver_pays,
                           'payment_responsibility', pbd.payment_responsibility,
                           'cod_amount', pbd.cod_amount,
                           'delivery_status', pbd.delivery_status,
                           'zone_id', pbd.zone_id,
                           'zone_name', pbd.zone_name,
                           'pricing_source', pbd.pricing_source,
                           'recommended_fare', pbd.recommended_fare,
                           'min_allowed_fare', pbd.min_allowed_fare,
                           'pickup_otp_required', pbd.pickup_otp_required,
                           'delivery_otp_required', pbd.delivery_otp_required,
                           'pod_required', pbd.pod_required,
                           'max_delivery_attempts', pbd.max_delivery_attempts,
                           'delivery_attempt_count', pbd.delivery_attempt_count
                       )
                   ELSE NULL END AS parcel_details,
                   CASE WHEN r.service_type = 'rental' AND rbd.ride_id IS NOT NULL THEN
                       jsonb_build_object(
                           'package_id', rbd.package_id,
                           'package_title', COALESCE(rbd.package_title, rp.title),
                           'with_driver', rbd.with_driver,
                           'booked_hours', rbd.booked_hours,
                           'included_hours', COALESCE(rbd.included_hours, rp.included_hours),
                           'included_distance_km', COALESCE(rbd.included_distance_km, rp.included_distance_km),
                           'base_fare', COALESCE(rbd.base_fare, rp.base_fare),
                           'extra_km_fare', COALESCE(rbd.extra_km_fare, rp.extra_km_fare),
                           'extra_hour_fare', COALESCE(rbd.extra_hour_fare, rp.extra_hour_fare),
                           'recommended_fare', rbd.recommended_fare,
                           'min_allowed_fare', rbd.min_allowed_fare,
                           'scheduled_pickup_at', r.scheduled_pickup_at
                       )
                   ELSE NULL END AS rental_details,
                   CASE WHEN r.service_type = 'freight' AND fbd.ride_id IS NOT NULL THEN
                       jsonb_build_object(
                           'vehicle_category', fbd.vehicle_category,
                           'vehicle_base_charge', fbd.vehicle_base_charge,
                           'loaders_count', fbd.loaders_count,
                           'loaders_charge', fbd.loaders_charge,
                           'cargo_description', fbd.cargo_description,
                           'cargo_type', fbd.cargo_type,
                           'cargo_photo_url', fbd.cargo_photo_url,
                           'pickup_urgency', fbd.pickup_urgency,
                           'closed_body_required', fbd.closed_body_required,
                           'passenger_assist_ride', fbd.passenger_assist_ride,
                           'weight_kg', fbd.weight_kg,
                           'dimensions_cm', fbd.dimensions_cm,
                           'packages_count', fbd.packages_count,
                           'is_fragile', fbd.is_fragile,
                           'declared_value', fbd.declared_value,
                           'insurance_requested', fbd.insurance_requested,
                           'special_instructions', fbd.special_instructions,
                           'sender_name', fbd.sender_name,
                           'sender_phone_masked', fbd.sender_phone_masked,
                           'receiver_name', fbd.receiver_name,
                           'receiver_phone_masked', fbd.receiver_phone_masked,
                           'receiver_pays', fbd.receiver_pays,
                           'payment_responsibility', fbd.payment_responsibility,
                           'cod_amount', fbd.cod_amount,
                           'freight_status', fbd.freight_status,
                           'zone_id', fbd.zone_id,
                           'zone_name', fbd.zone_name,
                           'pricing_source', fbd.pricing_source,
                           'recommended_fare', fbd.recommended_fare,
                           'min_allowed_fare', fbd.min_allowed_fare,
                           'pickup_otp_required', fbd.pickup_otp_required,
                           'pickup_photo_required', fbd.pickup_photo_required,
                           'delivery_otp_required', fbd.delivery_otp_required,
                           'pod_photo_required', fbd.pod_photo_required
                       )
                   ELSE NULL END AS freight_details
            FROM rides r
            LEFT JOIN city_to_city_details c2c ON c2c.ride_id = r.id AND r.service_type = 'city_to_city'
            LEFT JOIN intercity_cities oc ON oc.id = c2c.origin_city_id
            LEFT JOIN intercity_cities dc ON dc.id = c2c.destination_city_id
            LEFT JOIN parcel_booking_details pbd ON pbd.ride_id = r.id AND r.service_type = 'parcel'
            LEFT JOIN rental_booking_details rbd ON rbd.ride_id = r.id AND r.service_type = 'rental'
            LEFT JOIN rental_packages rp ON rp.id = rbd.package_id
            LEFT JOIN freight_booking_details fbd ON fbd.ride_id = r.id AND r.service_type = 'freight'
            WHERE r.status = 'placed'
              AND (
                  (r.scheduled_pickup_at IS NULL AND r.created_at > (CURRENT_TIMESTAMP - ($1 * INTERVAL '1 second')))
                  OR (r.scheduled_pickup_at IS NOT NULL AND r.scheduled_pickup_at > CURRENT_TIMESTAMP)
              )
        `;
        const params = [searchTimerSeconds];

        if (vehicle_type_code) {
            params.push(String(vehicle_type_code).trim().toLowerCase());
            query += ` AND LOWER(TRIM(r.vehicle_type_code)) = $${params.length}`;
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
