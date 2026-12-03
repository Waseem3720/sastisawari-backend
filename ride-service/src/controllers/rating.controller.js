const RatingModel = require("../models/rating.model");
const RideModel = require("../models/ride.model");
const identityDb = require("../config/identityDb");
const { isValidUuid, normalizeUuid } = require("../utils/validation");
const { success, error } = require("../utils/response");

const RatingController = {
    // POST /api/v1/rides/:id/rate
    async rateRide(req, res) {
        try {
            const rideId = normalizeUuid(req.params.id);
            if (!isValidUuid(rideId)) {
                return error(res, "Valid ride ID UUID is required", 400);
            }

            const { score, quick_tags, comments } = req.body || {};
            const numericScore = Number(score);
            if (!Number.isInteger(numericScore) || numericScore < 1 || numericScore > 5) {
                return error(res, "Rating score must be an integer between 1 and 5", 400);
            }

            const ride = await RideModel.findById(rideId);
            if (!ride) return error(res, "Ride not found", 404);
            if (ride.status !== "completed") return error(res, "Can only rate completed trips", 400);

            const raterUserId = normalizeUuid(req.user.id);
            const isPassenger = normalizeUuid(ride.passenger_user_id) === raterUserId;
            const isDriver = Boolean(ride.driver_user_id) && normalizeUuid(ride.driver_user_id) === raterUserId;

            if (!isPassenger && !isDriver) {
                return error(res, "Only the ride passenger or assigned driver can rate this trip", 403);
            }

            const ratedUserId = isPassenger ? ride.driver_user_id : ride.passenger_user_id;
            if (!ratedUserId) {
                return error(res, "Target user for rating not found", 400);
            }

            const existing = await RatingModel.findByRideAndRater(rideId, raterUserId);
            if (existing) {
                return error(res, "You have already submitted a rating for this ride", 409);
            }

            let rating;
            try {
                rating = await RatingModel.createRating({
                    ride_id: rideId,
                    rater_user_id: raterUserId,
                    rated_user_id: ratedUserId,
                    score: numericScore,
                    quick_tags: Array.isArray(quick_tags) ? quick_tags : [],
                    comments: comments || null
                });
            } catch (dupErr) {
                if (dupErr && dupErr.code === "23505") {
                    return error(res, "You have already submitted a rating for this ride", 409);
                }
                throw dupErr;
            }

            if (identityDb.pool) {
                try {
                    const avgScore = await RatingModel.getAverageScoreForUser(ratedUserId);
                    if (avgScore != null) {
                        await identityDb.pool.query(
                            "UPDATE users SET rating_avg = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
                            [ratedUserId, avgScore]
                        );
                    }
                } catch (avgErr) {
                    console.warn(`Failed to sync rating_avg for user ${ratedUserId}:`, avgErr.message);
                }
            }

            return success(res, "Rating submitted successfully. Thank you for your feedback!", rating, 201);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/rides/:id/rating
    async getRating(req, res) {
        try {
            const rideId = normalizeUuid(req.params.id);
            if (!isValidUuid(rideId)) {
                return error(res, "Valid ride ID UUID is required", 400);
            }

            const ride = await RideModel.findById(rideId);
            if (!ride) return error(res, "Ride not found", 404);

            const viewerId = normalizeUuid(req.user.id);
            const isParticipant = normalizeUuid(ride.passenger_user_id) === viewerId
                || (Boolean(ride.driver_user_id) && normalizeUuid(ride.driver_user_id) === viewerId);
            if (!isParticipant) {
                return error(res, "Only trip participants can view this ride's rating", 403);
            }

            const ratings = await RatingModel.getRatingsByRide(rideId);
            if (!ratings.length) {
                return success(res, "Rating retrieved", null);
            }

            const myRating = ratings.find((r) => normalizeUuid(r.rater_user_id) === viewerId) || null;
            const receivedRating = ratings.find((r) => normalizeUuid(r.rated_user_id) === viewerId) || null;
            const primary = myRating || receivedRating || ratings[0];

            return success(res, "Rating retrieved", {
                ...primary,
                my_rating: myRating,
                received_rating: receivedRating,
                ratings
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = RatingController;
