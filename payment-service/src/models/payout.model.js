const db = require("../config/db");

const PayoutModel = {
    async createPayoutRequest({ driver_user_id, amount, payout_method, bank_name = null, account_title, account_number_iban }) {
        const res = await db.query(
            `INSERT INTO payout_requests (
                driver_user_id, amount, payout_method, bank_name, account_title, account_number_iban, status
            ) VALUES ($1, $2, $3, $4, $5, $6, 'pending')
            RETURNING *`,
            [driver_user_id, amount, payout_method, bank_name, account_title, account_number_iban]
        );
        return res.rows[0];
    },

    async listPayoutRequests({ status = null, limit = 20, offset = 0 }) {
        let query = "SELECT * FROM payout_requests WHERE 1=1";
        const params = [];

        if (status) {
            params.push(status);
            query += ` AND status = $${params.length}`;
        }

        query += ` ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
        params.push(limit, offset);

        const res = await db.query(query, params);
        return res.rows;
    },

    async getById(id) {
        const res = await db.query("SELECT * FROM payout_requests WHERE id = $1", [id]);
        return res.rows[0] || null;
    },

    async updateStatus(id, { status, rejection_reason = null, adminId = null }) {
        const res = await db.query(
            `UPDATE payout_requests
             SET status = $2,
                 rejection_reason = $3,
                 processed_by_admin_id = $4,
                 processed_at = CURRENT_TIMESTAMP,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING *`,
            [id, status, rejection_reason, adminId]
        );
        return res.rows[0] || null;
    }
};

module.exports = PayoutModel;
