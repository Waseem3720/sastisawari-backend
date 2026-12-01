const OfferModel = require("../models/offer.model");
const { requireRideSettings } = require("../utils/rideSettings");
const { success, error } = require("../utils/response");

const OfferController = {
    // POST /api/v1/rides/:id/offers (Driver submits counter-offer or accepts fare)
    async createOffer(req, res) {
        try {
            const rideId = req.params.id;
            const { offered_fare, estimated_arrival_mins } = req.body;

            if (!offered_fare || Number(offered_fare) <= 0) {
                return error(res, "Valid offered fare is required", 400);
            }

            const etaMins = parseInt(estimated_arrival_mins, 10);
            if (!Number.isInteger(etaMins) || etaMins <= 0) {
                return error(res, "Valid positive estimated_arrival_mins is required", 400);
            }

            const { offerTimeoutSeconds } = await requireRideSettings();

            const { offer, isAutoAccepted } = await OfferModel.createOffer({
                ride_id: rideId,
                driver_user_id: req.user.id,
                offered_fare: Number(offered_fare),
                estimated_arrival_mins: etaMins,
                offer_timeout_seconds: offerTimeoutSeconds
            });

            return success(
                res,
                isAutoAccepted
                    ? "Offer matches passenger proposed fare! Ride confirmed automatically via Auto-Accept."
                    : `Counter-offer sent to passenger. ${offerTimeoutSeconds}-second decision window started.`,
                { offer, is_auto_accepted: isAutoAccepted },
                201
            );
        } catch (err) {
            return error(res, err.message, err.statusCode || 400);
        }
    },

    // GET /api/v1/rides/:id/offers (Passenger views incoming offers)
    async getOffers(req, res) {
        try {
            const rideId = req.params.id;
            const offers = await OfferModel.getOffersForRide(rideId);
            return success(res, "Active offers retrieved", offers);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/rides/:id/offers/:offerId/accept (Passenger picks an offer)
    async acceptOffer(req, res) {
        try {
            const offerId = req.params.offerId;
            const result = await OfferModel.acceptOffer(offerId, req.user.id);

            return success(res, "Offer accepted! Captain assigned and on the way.", result);
        } catch (err) {
            return error(res, err.message, 400);
        }
    },

    // POST /api/v1/rides/:id/offers/:offerId/decline
    async declineOffer(req, res) {
        try {
            const offerId = req.params.offerId;
            const declined = await OfferModel.declineOffer(offerId, req.user.id);

            if (!declined) {
                return error(res, "Offer not found or already processed", 404);
            }

            return success(res, "Offer declined", declined);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/rides/:id/offers/:offerId/withdraw (Captain withdraws offer)
    async withdrawOffer(req, res) {
        try {
            const offerId = req.params.offerId;
            const withdrawn = await OfferModel.withdrawOffer(offerId, req.user.id);

            if (!withdrawn) {
                return error(res, "Offer not found or is no longer pending", 404);
            }

            return success(res, "Offer withdrawn successfully", withdrawn);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = OfferController;
