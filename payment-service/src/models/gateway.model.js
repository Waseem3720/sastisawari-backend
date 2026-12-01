const db = require("../config/db");

const GatewayModel = {
    async getGatewayConfig(gateway) {
        const res = await db.query(
            "SELECT * FROM payment_gateway_configs WHERE gateway = $1 AND is_active = TRUE",
            [gateway]
        );
        return res.rows[0] || null;
    },

    async logPayment({ ride_id = null, user_id, gateway, amount, gateway_txn_ref = null, status = "pending", raw_response = null }) {
        const res = await db.query(
            `INSERT INTO payment_transactions (
                ride_id, user_id, gateway, amount, gateway_txn_ref, status, raw_gateway_response
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING *`,
            [ride_id, user_id, gateway, amount, gateway_txn_ref, status, raw_response ? JSON.stringify(raw_response) : null]
        );
        return res.rows[0];
    },

    async updatePaymentStatus(id, status, gateway_txn_ref = null) {
        const res = await db.query(
            `UPDATE payment_transactions
             SET status = $2,
                 gateway_txn_ref = COALESCE($3, gateway_txn_ref),
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING *`,
            [id, status, gateway_txn_ref]
        );
        return res.rows[0] || null;
    }
};

module.exports = GatewayModel;
