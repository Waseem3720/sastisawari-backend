const db = require("../config/db");
const paymentDb = require("../config/paymentDb");
const identityDb = require("../config/identityDb");
const IntercityModel = require("./intercity.model");
const RideModel = require("./ride.model");
const { createHttpError, normalizeUuid } = require("../utils/validation");

async function assertDriverServiceVehicleEligibility(client, ride, driverUserId, { expireIfOverdue = false } = {}) {
    if (!ride) return;

    if (ride.service_type === "city_to_city" && ride.scheduled_pickup_at && new Date(ride.scheduled_pickup_at).getTime() <= Date.now()) {
        if (expireIfOverdue) {
            await client.query(
                `UPDATE rides
                 SET status = 'cancelled',
                     cancelled_by = 'system',
                     cancellation_reason = 'Scheduled departure time expired',
                     cancelled_at = CURRENT_TIMESTAMP,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1 AND status = 'placed'`,
                [ride.id]
            );
            await client.query(
                `UPDATE ride_offers
                 SET status = 'expired'
                 WHERE ride_id = $1 AND status = 'pending'`,
                [ride.id]
            );
            await IntercityModel.releaseSharedSeatsForRideInTx(client, ride.id);
            await client.query("COMMIT");
        }
        const err = createHttpError("Scheduled Intercity departure time has passed and is no longer accepting offers", 409);
        if (expireIfOverdue) err._alreadyCommitted = true;
        throw err;
    }

    if (!driverUserId) return;
    if (!["city_to_city", "cab"].includes(ride.service_type)) return;

    const serviceLabel = ride.service_type === "city_to_city" ? "Intercity" : "Cab";
    const driverVehicle = await identityDb.findDriverActiveVehicle(driverUserId);
    if (!driverVehicle || !driverVehicle.vehicle_type_active) {
        throw createHttpError(`Driver must have an active registered vehicle to bid on ${serviceLabel} rides`, 403);
    }

    const requestedCode = String(ride.vehicle_type_code || "").trim().toLowerCase();
    const driverCode = String(driverVehicle.vehicle_type_code || "").trim().toLowerCase();
    if (requestedCode && driverCode !== requestedCode) {
        throw createHttpError(
            `Registered vehicle (${driverCode}) does not match requested ${serviceLabel} vehicle (${requestedCode})`,
            403
        );
    }
}

async function assertDriverBookingQuotaWithinTx(client, driverUserId) {
    await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('driver_booking:' || $1::text))",
        [driverUserId]
    );
    const inFlightCount = await RideModel.countInFlightDriverRides(driverUserId, client);
    const subCheck = await paymentDb.checkDriverSubscriptionEligibility(driverUserId, { inFlightCount });
    if (subCheck.required && !subCheck.eligible) {
        throw createHttpError("Active driver subscription booking quota reached or expired", 403);
    }
}

const OfferModel = {
    async createOffer({
        ride_id,
        driver_user_id,
        offered_fare,
        estimated_arrival_mins,
        offer_timeout_seconds,
        min_bid_below_zone_percent = 0
    }) {
        const normalizedRideId = normalizeUuid(ride_id);
        const normalizedDriverId = normalizeUuid(driver_user_id);
        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            // Lock parent ride row so bidding & acceptance serialize cleanly on the same ride
            const rideRes = await client.query("SELECT * FROM rides WHERE id = $1 FOR UPDATE", [normalizedRideId]);
            const ride = rideRes.rows[0];

            if (!ride) {
                throw createHttpError("Ride not found", 404);
            }
            if (normalizeUuid(ride.passenger_user_id) === normalizedDriverId) {
                throw createHttpError("Driver cannot submit an offer for their own ride", 400);
            }
            if (ride.status !== "placed") {
                throw createHttpError("Ride is no longer accepting offers", 409);
            }

            await assertDriverServiceVehicleEligibility(client, ride, normalizedDriverId, { expireIfOverdue: true });

            let cabDetailFloor = 0;
            if (ride.service_type === "cab") {
                try {
                    const cabDetailRes = await client.query(
                        "SELECT min_allowed_fare FROM cab_booking_details WHERE ride_id = $1 LIMIT 1",
                        [normalizedRideId]
                    );
                    cabDetailFloor = cabDetailRes.rows[0]?.min_allowed_fare != null
                        ? Number(cabDetailRes.rows[0].min_allowed_fare)
                        : 0;
                } catch {
                    cabDetailFloor = 0;
                }
            }

            if (cabDetailFloor > 0 && offered_fare < cabDetailFloor) {
                throw createHttpError(`Offered fare cannot be below minimum allowed Cab fare (Rs ${cabDetailFloor})`, 400);
            } else if (ride.zone_id) {
                const zoneFareRes = await client.query(
                    "SELECT min_fare FROM zone_fare_configs WHERE zone_id = $1 AND LOWER(TRIM(vehicle_type_code)) = LOWER(TRIM($2)) LIMIT 1",
                    [ride.zone_id, ride.vehicle_type_code]
                );
                const minZoneFare = zoneFareRes.rows[0] ? Number(zoneFareRes.rows[0].min_fare) : 0;
                const pct = Math.min(Math.max(Number(min_bid_below_zone_percent || 0), 0), 100);
                const minAllowedZoneFare = Number((minZoneFare * (1 - pct / 100)).toFixed(2));
                if (minAllowedZoneFare > 0 && offered_fare < minAllowedZoneFare) {
                    throw createHttpError(`Offered fare cannot be below zone minimum fare (Rs ${minAllowedZoneFare})`, 400);
                }
            } else if (ride.service_type === "cab") {
                try {
                    const globalFareRes = await client.query(
                        "SELECT min_fare FROM cab_vehicle_fares WHERE LOWER(TRIM(vehicle_type_code)) = LOWER(TRIM($1)) AND is_active = TRUE LIMIT 1",
                        [ride.vehicle_type_code]
                    );
                    const minGlobalFare = globalFareRes.rows[0] ? Number(globalFareRes.rows[0].min_fare) : 0;
                    const pct = Math.min(Math.max(Number(min_bid_below_zone_percent || 0), 0), 100);
                    const minAllowedGlobalFare = Number((minGlobalFare * (1 - pct / 100)).toFixed(2));
                    if (minAllowedGlobalFare > 0 && offered_fare < minAllowedGlobalFare) {
                        throw createHttpError(`Offered fare cannot be below minimum allowed Cab fare (Rs ${minAllowedGlobalFare})`, 400);
                    }
                } catch (err) {
                    if (err.statusCode) throw err;
                }
            }

            // Expire any stale pending offers from this driver before checking duplicates
            await client.query(
                `UPDATE ride_offers
                 SET status = 'expired'
                 WHERE ride_id = $1 AND driver_user_id = $2
                   AND status = 'pending' AND expires_at <= CURRENT_TIMESTAMP`,
                [normalizedRideId, normalizedDriverId]
            );

            const duplicateRes = await client.query(
                `SELECT id
                 FROM ride_offers
                 WHERE ride_id = $1 AND driver_user_id = $2
                   AND (status = 'accepted' OR (status = 'pending' AND expires_at > CURRENT_TIMESTAMP))
                 LIMIT 1`,
                [normalizedRideId, normalizedDriverId]
            );
            if (duplicateRes.rows[0]) {
                throw createHttpError("You already have an active offer for this ride", 409);
            }

            await assertDriverBookingQuotaWithinTx(client, normalizedDriverId);

            const offerRes = await client.query(
                `INSERT INTO ride_offers (
                    ride_id, driver_user_id, offered_fare, estimated_arrival_mins, status, expires_at
                ) VALUES (
                    $1, $2, $3, $4, 'pending', CURRENT_TIMESTAMP + ($5 * INTERVAL '1 second')
                ) RETURNING *`,
                [normalizedRideId, normalizedDriverId, offered_fare, estimated_arrival_mins, offer_timeout_seconds]
            );
            let offer = offerRes.rows[0];

            // Auto-Accept Evaluation (RIDE-6 & DREQ-4)
            let isAutoAccepted = false;
            let updatedRide = null;
            if (ride.auto_accept_enabled && Number(offered_fare) <= Number(ride.passenger_proposed_fare)) {
                const acceptedOfferRes = await client.query(
                    `UPDATE ride_offers SET status = 'accepted' WHERE id = $1 RETURNING *`,
                    [offer.id]
                );
                await client.query(
                    `UPDATE ride_offers SET status = 'declined' WHERE ride_id = $1 AND id != $2 AND status = 'pending'`,
                    [normalizedRideId, offer.id]
                );
                const rideUpdateRes = await client.query(
                    `UPDATE rides
                     SET driver_user_id = $2, agreed_fare = $3, status = 'accepted', updated_at = CURRENT_TIMESTAMP
                     WHERE id = $1 AND status = 'placed'
                     RETURNING *`,
                    [normalizedRideId, normalizedDriverId, offered_fare]
                );
                isAutoAccepted = true;
                offer = acceptedOfferRes.rows[0] || { ...offer, status: "accepted" };
                updatedRide = rideUpdateRes.rows[0] || null;
            }

            await client.query("COMMIT");
            return {
                offer,
                isAutoAccepted,
                passenger_user_id: normalizeUuid(ride.passenger_user_id),
                ride: updatedRide
            };
        } catch (err) {
            if (!err._alreadyCommitted) {
                await client.query("ROLLBACK");
            }
            throw err;
        } finally {
            client.release();
        }
    },

    async getOffersForRide(rideId, { driverUserId = null } = {}) {
        const normalizedRideId = normalizeUuid(rideId);
        const params = [normalizedRideId];
        let driverFilter = "";
        if (driverUserId) {
            params.push(normalizeUuid(driverUserId));
            driverFilter = ` AND ro.driver_user_id = $${params.length}`;
        }

        const res = await db.query(
            `SELECT ro.*
             FROM ride_offers ro
             WHERE ro.ride_id = $1
               AND (ro.status = 'accepted' OR (ro.status = 'pending' AND ro.expires_at > CURRENT_TIMESTAMP))
               ${driverFilter}
             ORDER BY ro.created_at DESC`,
            params
        );
        return res.rows;
    },

    async acceptOffer({ rideId, offerId, passengerUserId }) {
        const normalizedRideId = normalizeUuid(rideId);
        const normalizedOfferId = normalizeUuid(offerId);
        const normalizedPassengerId = normalizeUuid(passengerUserId);
        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            // Lock the ride FIRST (matching createOffer lock order) to serialize concurrent accepts and prevent deadlocks
            const rideRes = await client.query("SELECT * FROM rides WHERE id = $1 FOR UPDATE", [normalizedRideId]);
            const ride = rideRes.rows[0];

            if (!ride) {
                throw createHttpError("Ride not found", 404);
            }
            if (normalizeUuid(ride.passenger_user_id) !== normalizedPassengerId) {
                throw createHttpError("Unauthorized: you do not own this ride", 403);
            }
            if (ride.status !== "placed") {
                throw createHttpError("Ride is no longer accepting offers", 409);
            }

            await assertDriverServiceVehicleEligibility(client, ride, null, { expireIfOverdue: true });

            const offerRes = await client.query("SELECT * FROM ride_offers WHERE id = $1 FOR UPDATE", [normalizedOfferId]);
            const offer = offerRes.rows[0];

            if (!offer) {
                throw createHttpError("Offer not found", 404);
            }
            if (normalizeUuid(offer.ride_id) !== normalizedRideId) {
                throw createHttpError("Offer does not belong to the specified ride", 400);
            }
            if (offer.status !== "pending") {
                throw createHttpError(`Offer cannot be accepted because it is already ${offer.status}`, 409);
            }
            if (new Date(offer.expires_at).getTime() <= Date.now()) {
                throw createHttpError("Offer has expired", 400);
            }

            const offerDriverId = normalizeUuid(offer.driver_user_id);
            await assertDriverServiceVehicleEligibility(client, ride, offerDriverId);
            await assertDriverBookingQuotaWithinTx(client, offerDriverId);

            // 1. Atomically mark chosen offer accepted
            const acceptedOfferRes = await client.query(
                `UPDATE ride_offers
                 SET status = 'accepted'
                 WHERE id = $1 AND ride_id = $2 AND status = 'pending'
                 RETURNING *`,
                [normalizedOfferId, normalizedRideId]
            );
            if (!acceptedOfferRes.rows[0]) {
                throw createHttpError("Offer is no longer pending", 409);
            }

            // 2. Decline all remaining pending competing offers for this ride
            await client.query(
                `UPDATE ride_offers
                 SET status = 'declined'
                 WHERE ride_id = $1 AND id != $2 AND status = 'pending'`,
                [normalizedRideId, normalizedOfferId]
            );

            // 3. Atomically assign ride to driver and transition status to accepted
            const updatedRideRes = await client.query(
                `UPDATE rides
                 SET driver_user_id = $2, agreed_fare = $3, status = 'accepted', updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1 AND status = 'placed'
                 RETURNING *`,
                [normalizedRideId, offer.driver_user_id, offer.offered_fare]
            );
            if (!updatedRideRes.rows[0]) {
                throw createHttpError("Ride is no longer accepting offers", 409);
            }

            await client.query("COMMIT");
            return {
                ride: updatedRideRes.rows[0],
                accepted_offer: acceptedOfferRes.rows[0]
            };
        } catch (err) {
            if (!err._alreadyCommitted) {
                await client.query("ROLLBACK");
            }
            throw err;
        } finally {
            client.release();
        }
    },

    async declineOffer({ rideId, offerId, passengerUserId }) {
        const normalizedRideId = normalizeUuid(rideId);
        const normalizedOfferId = normalizeUuid(offerId);
        const normalizedPassengerId = normalizeUuid(passengerUserId);
        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            const rideRes = await client.query("SELECT * FROM rides WHERE id = $1 FOR UPDATE", [normalizedRideId]);
            const ride = rideRes.rows[0];
            if (!ride) throw createHttpError("Ride not found", 404);
            if (normalizeUuid(ride.passenger_user_id) !== normalizedPassengerId) {
                throw createHttpError("Unauthorized: you do not own this ride", 403);
            }
            if (ride.status !== "placed") {
                throw createHttpError("Ride is no longer accepting offer decisions", 409);
            }

            const offerRes = await client.query("SELECT * FROM ride_offers WHERE id = $1 FOR UPDATE", [normalizedOfferId]);
            const offer = offerRes.rows[0];
            if (!offer) throw createHttpError("Offer not found", 404);
            if (normalizeUuid(offer.ride_id) !== normalizedRideId) {
                throw createHttpError("Offer does not belong to the specified ride", 400);
            }
            if (offer.status !== "pending") {
                throw createHttpError(`Offer cannot be declined because it is already ${offer.status}`, 409);
            }

            const updatedRes = await client.query(
                `UPDATE ride_offers
                 SET status = 'declined'
                 WHERE id = $1 AND ride_id = $2 AND status = 'pending'
                 RETURNING *`,
                [normalizedOfferId, normalizedRideId]
            );

            await client.query("COMMIT");
            return {
                ride,
                offer: updatedRes.rows[0]
            };
        } catch (err) {
            if (!err._alreadyCommitted) {
                await client.query("ROLLBACK");
            }
            throw err;
        } finally {
            client.release();
        }
    },

    async withdrawOffer({ rideId, offerId, driverUserId }) {
        const normalizedRideId = normalizeUuid(rideId);
        const normalizedOfferId = normalizeUuid(offerId);
        const normalizedDriverId = normalizeUuid(driverUserId);
        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            const rideRes = await client.query("SELECT * FROM rides WHERE id = $1 FOR UPDATE", [normalizedRideId]);
            const ride = rideRes.rows[0];
            if (!ride) throw createHttpError("Ride not found", 404);

            const offerRes = await client.query("SELECT * FROM ride_offers WHERE id = $1 FOR UPDATE", [normalizedOfferId]);
            const offer = offerRes.rows[0];
            if (!offer) throw createHttpError("Offer not found", 404);
            if (normalizeUuid(offer.ride_id) !== normalizedRideId) {
                throw createHttpError("Offer does not belong to the specified ride", 400);
            }
            if (normalizeUuid(offer.driver_user_id) !== normalizedDriverId) {
                throw createHttpError("Unauthorized: you do not own this offer", 403);
            }
            if (offer.status !== "pending") {
                throw createHttpError(`Offer cannot be withdrawn because it is already ${offer.status}`, 409);
            }

            const updatedRes = await client.query(
                `UPDATE ride_offers
                 SET status = 'withdrawn'
                 WHERE id = $1 AND ride_id = $2 AND driver_user_id = $3 AND status = 'pending'
                 RETURNING *`,
                [normalizedOfferId, normalizedRideId, normalizedDriverId]
            );

            await client.query("COMMIT");
            return {
                ride,
                offer: updatedRes.rows[0]
            };
        } catch (err) {
            if (!err._alreadyCommitted) {
                await client.query("ROLLBACK");
            }
            throw err;
        } finally {
            client.release();
        }
    }
};

module.exports = OfferModel;
