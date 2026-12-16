const db = require("../config/db");
const paymentDb = require("../config/paymentDb");
const identityDb = require("../config/identityDb");
const IntercityModel = require("./intercity.model");
const ParcelModel = require("./parcel.model");
const RentalModel = require("./rental.model");
const FreightModel = require("./freight.model");
const RideModel = require("./ride.model");
const { normalizeVehicleCode } = require("../services/cabPricing.service");
const { resolveRequiredParcelWeightKg, checkVehicleEligibilityForParcel } = require("../services/parcelPricing.service");
const {
    isDriverVehicleEligibleForFreight,
    checkVehicleEligibilityForFreight
} = require("../services/freightPricing.service");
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

    if (ride.service_type === "rental" && ride.scheduled_pickup_at && new Date(ride.scheduled_pickup_at).getTime() <= Date.now()) {
        if (expireIfOverdue) {
            await client.query(
                `UPDATE rides
                 SET status = 'cancelled',
                     cancelled_by = 'system',
                     cancellation_reason = 'Scheduled rental pickup time expired',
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
            await client.query("COMMIT");
        }
        const err = createHttpError("Scheduled Rental pickup time has passed and is no longer accepting offers", 409);
        if (expireIfOverdue) err._alreadyCommitted = true;
        throw err;
    }

    if (!driverUserId) return;
    if (!["city_to_city", "cab", "parcel", "rental", "freight"].includes(ride.service_type)) return;

    const serviceLabel = ride.service_type === "city_to_city"
        ? "Intercity"
        : (ride.service_type === "parcel"
            ? "Parcel"
            : (ride.service_type === "rental"
                ? "Rental"
                : (ride.service_type === "freight" ? "Freight" : "Cab")));
    const driverVehicle = await identityDb.findDriverActiveVehicle(driverUserId);
    if (!driverVehicle || !driverVehicle.vehicle_type_active) {
        throw createHttpError(`Driver must have an active registered vehicle to bid on ${serviceLabel} rides`, 403);
    }

    const requestedCode = String(ride.vehicle_type_code || "").trim().toLowerCase();
    const driverCode = String(driverVehicle.vehicle_type_code || "").trim().toLowerCase();
    if (ride.service_type !== "freight" && requestedCode && driverCode !== requestedCode) {
        throw createHttpError(
            `Registered vehicle (${driverCode}) does not match requested ${serviceLabel} vehicle (${requestedCode})`,
            403
        );
    }

    if (ride.service_type === "parcel") {
        const [parcelSettings, parcelDetails, parcelVehicleFare] = await Promise.all([
            ParcelModel.getSettings(client),
            ParcelModel.getParcelDetails(ride.id, client),
            ParcelModel.findAnyVehicleFare(driverCode, client)
        ]);
        if (parcelSettings && parcelSettings.service_enabled === false) {
            throw createHttpError("Parcel service is currently disabled", 403);
        }
        let requiredCapacityKg = 0;
        if (parcelDetails) {
            const weightCheck = resolveRequiredParcelWeightKg({
                weightTierCode: parcelDetails.weight_tier,
                weightKg: parcelDetails.weight_kg,
                parcelSettings
            });
            requiredCapacityKg = weightCheck.requiredCapacityKg;
        }
        const elig = checkVehicleEligibilityForParcel({
            vehicleType: {
                code: driverVehicle.vehicle_type_code,
                max_weight_kg: driverVehicle.max_weight_kg,
                is_active: driverVehicle.vehicle_type_active
            },
            parcelSettings,
            parcelVehicleFare,
            requiredCapacityKg
        });
        if (!elig.eligible) {
            throw createHttpError(elig.reason, 403);
        }
        return { parcelSettings, parcelDetails };
    }
    if (ride.service_type === "rental") {
        const [rentalSettings, rentalDetails] = await Promise.all([
            RentalModel.getSettings(client),
            RentalModel.getRentalDetails(ride.id, client)
        ]);
        if (rentalSettings && rentalSettings.service_enabled === false) {
            throw createHttpError("Rental service is currently disabled", 403);
        }
        const allowed = Array.isArray(rentalSettings?.allowed_vehicle_codes)
            ? rentalSettings.allowed_vehicle_codes.map(normalizeVehicleCode).filter(Boolean)
            : [];
        if (allowed.length > 0 && !allowed.includes(driverCode)) {
            throw createHttpError(`Vehicle category "${driverCode}" is not enabled for Rental bookings`, 403);
        }
        return { rentalSettings, rentalDetails };
    }
    if (ride.service_type === "freight") {
        const [freightSettings, freightDetails, freightVehicleFare] = await Promise.all([
            FreightModel.getSettings(client),
            FreightModel.getFreightDetails(ride.id, client),
            FreightModel.findAnyVehicleFare(driverCode, client)
        ]);
        if (freightSettings && freightSettings.service_enabled === false) {
            throw createHttpError("Freight service is currently disabled", 403);
        }
        const matchesVehicle = isDriverVehicleEligibleForFreight({
            driverVehicleCode: driverCode,
            requestedVehicleCode: requestedCode,
            requestedCategory: freightDetails?.vehicle_category
        });
        if (!matchesVehicle) {
            throw createHttpError(
                `Registered vehicle (${driverCode}) does not match requested Freight category (${freightDetails?.vehicle_category || requestedCode})`,
                403
            );
        }
        const elig = checkVehicleEligibilityForFreight({
            vehicleType: {
                code: driverVehicle.vehicle_type_code,
                max_weight_kg: driverVehicle.max_weight_kg,
                is_active: driverVehicle.vehicle_type_active
            },
            vehicleCategoryEnum: freightDetails?.vehicle_category || driverCode,
            vehicleTypeCode: driverCode,
            freightSettings,
            freightVehicleFare,
            weightKg: freightDetails?.weight_kg != null ? Number(freightDetails.weight_kg) : null
        });
        if (!elig.eligible) {
            throw createHttpError(elig.reason, 403);
        }
        return { freightSettings, freightDetails };
    }
    return {};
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

            const eligibilityContext = await assertDriverServiceVehicleEligibility(client, ride, normalizedDriverId, { expireIfOverdue: true });

            if (ride.service_type === "parcel") {
                const parcelSettings = eligibilityContext?.parcelSettings || await ParcelModel.getSettings(client);
                const parcelDetails = eligibilityContext?.parcelDetails || await ParcelModel.getParcelDetails(normalizedRideId, client);

                if (parcelSettings && parcelSettings.bidding_enabled === false) {
                    const postedFare = Number(ride.passenger_proposed_fare || 0);
                    if (postedFare > 0 && Number(offered_fare) !== postedFare) {
                        throw createHttpError(
                            `Counter-bidding is disabled for Parcel deliveries; offered fare must match Rs ${postedFare}`,
                            400
                        );
                    }
                }

                const parcelDetailFloor = parcelDetails?.min_allowed_fare != null
                    ? Number(parcelDetails.min_allowed_fare)
                    : 0;

                if (parcelDetailFloor > 0 && offered_fare < parcelDetailFloor) {
                    throw createHttpError(
                        `Offered fare cannot be below minimum allowed Parcel fare (Rs ${parcelDetailFloor})`,
                        400
                    );
                } else if (parcelDetailFloor <= 0) {
                    const zoneFareRes = ride.zone_id
                        ? await ParcelModel.findZoneFareOverride(ride.zone_id, ride.vehicle_type_code, client)
                        : null;
                    const globalFareRes = zoneFareRes
                        ? null
                        : await ParcelModel.findActiveVehicleFare(ride.vehicle_type_code, client);
                    const minRuleFare = Number(zoneFareRes?.min_fare ?? globalFareRes?.min_fare ?? 0);
                    const pct = Math.min(
                        Math.max(Number(parcelSettings?.default_min_bid_below_percent ?? min_bid_below_zone_percent ?? 0), 0),
                        100
                    );
                    const minAllowedParcelFare = Number((minRuleFare * (1 - pct / 100)).toFixed(2));
                    if (minAllowedParcelFare > 0 && offered_fare < minAllowedParcelFare) {
                        throw createHttpError(
                            `Offered fare cannot be below minimum allowed Parcel fare (Rs ${minAllowedParcelFare})`,
                            400
                        );
                    }
                }
            } else if (ride.service_type === "rental") {
                const rentalSettings = eligibilityContext?.rentalSettings || await RentalModel.getSettings(client);
                const rentalDetails = eligibilityContext?.rentalDetails || await RentalModel.getRentalDetails(normalizedRideId, client);

                if (rentalSettings && rentalSettings.bidding_enabled === false) {
                    const postedFare = Number(ride.passenger_proposed_fare || 0);
                    if (postedFare > 0 && Number(offered_fare) !== postedFare) {
                        throw createHttpError(
                            `Counter-bidding is disabled for Rental bookings; offered fare must match Rs ${postedFare}`,
                            400
                        );
                    }
                }

                let rentalDetailFloor = rentalDetails?.min_allowed_fare != null
                    ? Number(rentalDetails.min_allowed_fare)
                    : 0;
                if (rentalDetailFloor <= 0 && rentalDetails?.base_fare != null) {
                    const pct = Math.min(
                        Math.max(Number(rentalSettings?.default_min_bid_below_percent ?? 0), 0),
                        100
                    );
                    rentalDetailFloor = Number((Number(rentalDetails.base_fare) * (1 - pct / 100)).toFixed(2));
                }
                if (rentalDetailFloor > 0 && offered_fare < rentalDetailFloor) {
                    throw createHttpError(
                        `Offered fare cannot be below minimum allowed Rental fare (Rs ${rentalDetailFloor})`,
                        400
                    );
                }
            } else if (ride.service_type === "freight") {
                const freightSettings = eligibilityContext?.freightSettings || await FreightModel.getSettings(client);
                const freightDetails = eligibilityContext?.freightDetails || await FreightModel.getFreightDetails(normalizedRideId, client);

                if (freightSettings && freightSettings.bidding_enabled === false) {
                    const postedFare = Number(ride.passenger_proposed_fare || 0);
                    if (postedFare > 0 && Number(offered_fare) !== postedFare) {
                        throw createHttpError(
                            `Counter-bidding is disabled for Freight deliveries; offered fare must match Rs ${postedFare}`,
                            400
                        );
                    }
                }

                const freightDetailFloor = freightDetails?.min_allowed_fare != null
                    ? Number(freightDetails.min_allowed_fare)
                    : 0;
                if (freightDetailFloor > 0 && offered_fare < freightDetailFloor) {
                    throw createHttpError(
                        `Offered fare cannot be below minimum allowed Freight fare (Rs ${freightDetailFloor})`,
                        400
                    );
                } else if (freightDetailFloor <= 0) {
                    const zoneFareRes = ride.zone_id
                        ? await FreightModel.findZoneFareOverride(ride.zone_id, ride.vehicle_type_code, client)
                        : null;
                    const globalFareRes = zoneFareRes
                        ? null
                        : await FreightModel.findActiveVehicleFare(ride.vehicle_type_code, client);
                    const minRuleFare = Number(zoneFareRes?.min_fare ?? globalFareRes?.min_fare ?? 0);
                    const pct = Math.min(
                        Math.max(Number(freightSettings?.default_min_bid_below_percent ?? min_bid_below_zone_percent ?? 0), 0),
                        100
                    );
                    const minAllowedFreightFare = Number((minRuleFare * (1 - pct / 100)).toFixed(2));
                    if (minAllowedFreightFare > 0 && offered_fare < minAllowedFreightFare) {
                        throw createHttpError(
                            `Offered fare cannot be below minimum allowed Freight fare (Rs ${minAllowedFreightFare})`,
                            400
                        );
                    }
                }
            } else {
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
