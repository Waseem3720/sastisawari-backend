const OfferModel = require("../models/offer.model");
const RideModel = require("../models/ride.model");
const identityDb = require("../config/identityDb");
const paymentDb = require("../config/paymentDb");
const { requireRideSettings } = require("../utils/rideSettings");
const { isValidUuid, normalizeUuid } = require("../utils/validation");
const { notifyOfferCreated, notifyOfferAccepted, notifyRideLifecycle } = require("../utils/notificationBridge");
const { success, error } = require("../utils/response");

function stripRideOtpFields(ride) {
    if (!ride || typeof ride !== "object") return ride;
    const { ride_start_otp, ...safeRide } = ride;
    return safeRide;
}

const MAX_FARE_PKR = 10000000;

const OfferController = {
    // POST /api/v1/rides/:id/offers (Verified driver submits counter-offer or accepts fare)
    async createOffer(req, res) {
        try {
            const rideId = normalizeUuid(req.params.id);
            if (!isValidUuid(rideId)) {
                return error(res, "Invalid ride ID format", 400);
            }

            const { offered_fare, estimated_arrival_mins } = req.body || {};

            const fare = Number(offered_fare);
            if (!Number.isFinite(fare) || fare <= 0) {
                return error(res, "Valid positive offered_fare is required", 400);
            }
            if (fare > MAX_FARE_PKR) {
                return error(res, `offered_fare cannot exceed Rs ${MAX_FARE_PKR}`, 400);
            }

            const etaMins = Number(estimated_arrival_mins);
            if (!Number.isInteger(etaMins) || etaMins <= 0) {
                return error(res, "Valid positive integer estimated_arrival_mins is required", 400);
            }

            const driverUserId = normalizeUuid(req.user.id);
            const { offerTimeoutSeconds, minAcceptAmount, minBidBelowZonePercent } = await requireRideSettings();

            if (minAcceptAmount > 0 && fare < minAcceptAmount) {
                return error(res, `Offered fare cannot be below minimum accepted fare (Rs ${minAcceptAmount})`, 400);
            }

            const inFlightCount = await RideModel.countInFlightDriverRides(driverUserId);
            const subCheck = await paymentDb.checkDriverSubscriptionEligibility(driverUserId, { inFlightCount });
            if (subCheck.required && !subCheck.eligible) {
                return error(res, "Active driver subscription plan or remaining booking quota is required to submit ride offers", 403);
            }

            const { offer, isAutoAccepted, passenger_user_id, ride } = await OfferModel.createOffer({
                ride_id: rideId,
                driver_user_id: driverUserId,
                offered_fare: Number(fare.toFixed(2)),
                estimated_arrival_mins: etaMins,
                offer_timeout_seconds: offerTimeoutSeconds,
                min_bid_below_zone_percent: minBidBelowZonePercent
            });

            const [enrichedOffer] = await identityDb.attachDriverSummaries([offer]);

            notifyOfferCreated({
                rideId,
                passengerUserId: passenger_user_id,
                driverUserId,
                offer: enrichedOffer,
                isAutoAccepted,
                ride: stripRideOtpFields(ride)
            });

            return success(
                res,
                isAutoAccepted
                    ? "Offer matches passenger proposed fare! Ride confirmed automatically via Auto-Accept."
                    : `Counter-offer sent to passenger. ${offerTimeoutSeconds}-second decision window started.`,
                { offer: enrichedOffer, is_auto_accepted: isAutoAccepted },
                201
            );
        } catch (err) {
            return error(res, err.message, err.statusCode || 400);
        }
    },

    // GET /api/v1/rides/:id/offers (Passenger views incoming offers)
    async getOffers(req, res) {
        try {
            const rideId = normalizeUuid(req.params.id);
            if (!isValidUuid(rideId)) {
                return error(res, "Invalid ride ID format", 400);
            }

            const ride = await RideModel.findById(rideId);
            if (!ride) {
                return error(res, "Ride not found", 404);
            }

            const userId = normalizeUuid(req.user.id);
            const isPassenger = normalizeUuid(ride.passenger_user_id) === userId;
            const isDriver = req.user.primary_role === "driver";
            if (!isPassenger && !isDriver) {
                return error(res, "Only the ride passenger or drivers can view offers", 403);
            }

            const offers = await OfferModel.getOffersForRide(
                rideId,
                isPassenger ? {} : { driverUserId: userId }
            );
            const enrichedOffers = await identityDb.attachDriverSummaries(offers);
            return success(res, "Active offers retrieved", enrichedOffers);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/rides/:id/offers/:offerId/accept (Passenger accepts an offer for their ride)
    async acceptOffer(req, res) {
        try {
            const rideId = normalizeUuid(req.params.id);
            const offerId = normalizeUuid(req.params.offerId);
            if (!isValidUuid(rideId) || !isValidUuid(offerId)) {
                return error(res, "Invalid ride ID or offer ID format", 400);
            }

            const passengerUserId = normalizeUuid(req.user.id);
            const result = await OfferModel.acceptOffer({
                rideId,
                offerId,
                passengerUserId
            });

            const [enrichedOffer] = await identityDb.attachDriverSummaries([result.accepted_offer]);
            const enrichedResult = {
                ...result,
                accepted_offer: enrichedOffer,
                driver: enrichedOffer ? enrichedOffer.driver : null,
                vehicle: enrichedOffer ? enrichedOffer.vehicle : null
            };

            const safeResult = {
                ...enrichedResult,
                ride: stripRideOtpFields(result.ride)
            };

            notifyOfferAccepted({
                rideId,
                passengerUserId,
                driverUserId: result.ride.driver_user_id,
                ride: stripRideOtpFields(result.ride),
                acceptedOffer: enrichedOffer
            });

            return success(res, "Offer accepted! Captain assigned and on the way.", safeResult);
        } catch (err) {
            return error(res, err.message, err.statusCode || 400);
        }
    },

    // POST /api/v1/rides/:id/offers/:offerId/decline
    async declineOffer(req, res) {
        try {
            const rideId = normalizeUuid(req.params.id);
            const offerId = normalizeUuid(req.params.offerId);
            if (!isValidUuid(rideId) || !isValidUuid(offerId)) {
                return error(res, "Invalid ride ID or offer ID format", 400);
            }

            const passengerUserId = normalizeUuid(req.user.id);
            const result = await OfferModel.declineOffer({
                rideId,
                offerId,
                passengerUserId
            });

            notifyRideLifecycle({
                eventType: "ride_offer_declined",
                rideId,
                passengerUserId,
                driverUserId: result.offer.driver_user_id,
                payload: { offer: result.offer }
            });

            return success(res, "Offer declined", result.offer);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // POST /api/v1/rides/:id/offers/:offerId/withdraw (Captain withdraws offer)
    async withdrawOffer(req, res) {
        try {
            const rideId = normalizeUuid(req.params.id);
            const offerId = normalizeUuid(req.params.offerId);
            if (!isValidUuid(rideId) || !isValidUuid(offerId)) {
                return error(res, "Invalid ride ID or offer ID format", 400);
            }

            const driverUserId = normalizeUuid(req.user.id);
            const result = await OfferModel.withdrawOffer({
                rideId,
                offerId,
                driverUserId
            });

            notifyRideLifecycle({
                eventType: "ride_offer_withdrawn",
                rideId,
                passengerUserId: result.ride.passenger_user_id,
                driverUserId,
                payload: { offer: result.offer }
            });

            return success(res, "Offer withdrawn successfully", result.offer);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    }
};

module.exports = OfferController;
