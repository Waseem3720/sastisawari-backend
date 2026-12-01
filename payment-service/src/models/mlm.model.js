const db = require("../config/db");

const MLMModel = {
    async recordDistribution({
        subscription_id,
        source_driver_user_id,
        beneficiary_user_id,
        depth_level,
        distributed_amount,
        qualification_status = "qualified"
    }) {
        const res = await db.query(
            `INSERT INTO mlm_fee_distributions (
                subscription_id, source_driver_user_id, beneficiary_user_id,
                depth_level, distributed_amount, qualification_status
            ) VALUES ($1, $2, $3, $4, $5, $6)
            RETURNING *`,
            [subscription_id, source_driver_user_id, beneficiary_user_id, depth_level, distributed_amount, qualification_status]
        );
        return res.rows[0];
    },

    async getDistributionsByBeneficiary(userId, { limit = 20, offset = 0 } = {}) {
        const res = await db.query(
            `SELECT * FROM mlm_fee_distributions
             WHERE beneficiary_user_id = $1
             ORDER BY created_at DESC
             LIMIT $2 OFFSET $3`,
            [userId, limit, offset]
        );
        return res.rows;
    }
};

module.exports = MLMModel;
