const db = require("../config/db");

const RatingModel = {
    async createRating({ ride_id, rater_user_id, rated_user_id, score, quick_tags = [], comments = null }) {
        const res = await db.query(
            `INSERT INTO trip_ratings (
                ride_id, rater_user_id, rated_user_id, score, quick_tags, comments
            ) VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (ride_id) DO UPDATE SET
                score = EXCLUDED.score,
                quick_tags = EXCLUDED.quick_tags,
                comments = EXCLUDED.comments
            RETURNING *`,
            [ride_id, rater_user_id, rated_user_id, score, quick_tags, comments]
        );
        return res.rows[0];
    },

    async getRatingByRide(rideId) {
        const res = await db.query("SELECT * FROM trip_ratings WHERE ride_id = $1", [rideId]);
        return res.rows[0] || null;
    }
};

module.exports = RatingModel;
