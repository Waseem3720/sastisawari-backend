const RatingModel = require("../models/rating.model");
const RideModel = require("../models/ride.model");
const { success, error } = require("../utils/response");

const RatingController = {
    // POST /api/v1/rides/:id/rate
    async rateRide(req, res) {
        try {
            const rideId = req.params.id;
            const { score, quick_tags, comments } = req.body;

            if (!score || score < 1 || score > 5) {
                return error(res, "Rating score must be between 1 and 5", 400);
            }

            const ride = await RideModel.findById(rideId);
            if (!ride) return error(res, "Ride not found", 404);
            if (ride.status !== "completed") return error(res, "Can only rate completed trips", 400);

            // Determine rated user
            const isPassenger = req.user.id === ride.passenger_user_id;
            const ratedUserId = isPassenger ? ride.driver_user_id : ride.passenger_user_id;

            if (!ratedUserId) {
                return error(res, "Target user for rating not found", 400);
            }

            const rating = await RatingModel.createRating({
                ride_id: rideId,
                rater_user_id: req.user.id,
                rated_user_id: ratedUserId,
                score: parseInt(score, 10),
                quick_tags: Array.isArray(quick_tags) ? quick_tags : [],
                comments: comments || null
            });

            return success(res, "Rating submitted successfully. Thank you for your feedback!", rating, 201);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/rides/:id/rating
    async getRating(req, res) {
        try {
            const rideId = req.params.id;
            const rating = await RatingModel.getRatingByRide(rideId);
            return success(res, "Rating retrieved", rating);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = RatingController;
