const db = require("../config/db");

let ratingSchemaEnsured = false;
async function ensureDualRatingConstraint() {
    if (ratingSchemaEnsured) return;
    ratingSchemaEnsured = true;
    try {
        await db.query("ALTER TABLE trip_ratings DROP CONSTRAINT IF EXISTS trip_ratings_ride_id_key");
        await db.query(
            "CREATE UNIQUE INDEX IF NOT EXISTS uq_trip_rating_ride_rater ON trip_ratings(ride_id, rater_user_id)"
        );
    } catch {
        // Skip during isolated unit tests where db.query is stubbed or table not created
    }
}

const RatingModel = {
    async findByRideAndRater(rideId, raterUserId) {
        await ensureDualRatingConstraint();
        const res = await db.query(
            "SELECT * FROM trip_ratings WHERE ride_id = $1 AND rater_user_id = $2 LIMIT 1",
            [rideId, raterUserId]
        );
        return res.rows[0] || null;
    },

    async createRating({ ride_id, rater_user_id, rated_user_id, score, quick_tags = [], comments = null }) {
        await ensureDualRatingConstraint();
        const res = await db.query(
            `INSERT INTO trip_ratings (
                ride_id, rater_user_id, rated_user_id, score, quick_tags, comments
            ) VALUES ($1, $2, $3, $4, $5, $6)
            RETURNING *`,
            [ride_id, rater_user_id, rated_user_id, score, quick_tags, comments]
        );
        return res.rows[0];
    },

    async getRatingsByRide(rideId) {
        await ensureDualRatingConstraint();
        const res = await db.query(
            "SELECT * FROM trip_ratings WHERE ride_id = $1 ORDER BY created_at ASC",
            [rideId]
        );
        return res.rows;
    },

    async getRatingByRide(rideId) {
        const rows = await this.getRatingsByRide(rideId);
        return rows[0] || null;
    },

    async getAverageScoreForUser(userId) {
        const res = await db.query(
            "SELECT ROUND(AVG(score)::numeric, 2) AS avg_score FROM trip_ratings WHERE rated_user_id = $1",
            [userId]
        );
        return res.rows[0]?.avg_score ?? null;
    }
};

module.exports = RatingModel;
