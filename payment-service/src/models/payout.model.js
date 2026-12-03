const db = require("../config/db");

let payoutColsEnsured = false;
async function ensurePayoutColumns() {
    if (payoutColsEnsured) return;
    payoutColsEnsured = true;
    try {
        await db.query("ALTER TABLE payout_requests ADD COLUMN IF NOT EXISTS provider_transfer_ref VARCHAR(120)");
        await db.query("ALTER TABLE payout_requests ADD COLUMN IF NOT EXISTS reconciliation_status VARCHAR(30) DEFAULT 'unreconciled'");
        await db.query("ALTER TABLE payout_requests ADD COLUMN IF NOT EXISTS raw_provider_response JSONB");
    } catch {
        // Ignore if table not ready
    }
}

const PayoutModel = {
    async createPayoutRequest({ driver_user_id, amount, payout_method, bank_name = null, account_title, account_number_iban }, client = db) {
        await ensurePayoutColumns();
        const res = await client.query(
            `INSERT INTO payout_requests (
                driver_user_id, amount, payout_method, bank_name, account_title, account_number_iban, status, reconciliation_status
            ) VALUES ($1, $2, $3, $4, $5, $6, 'pending', 'unreconciled')
            RETURNING *`,
            [driver_user_id, amount, payout_method, bank_name, account_title, account_number_iban]
        );
        return res.rows[0];
    },

    async listPayoutRequests({ status = null, limit = 20, offset = 0 }) {
        await ensurePayoutColumns();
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

    async getById(id, client = db) {
        await ensurePayoutColumns();
        const res = await client.query("SELECT * FROM payout_requests WHERE id = $1", [id]);
        return res.rows[0] || null;
    },

    async lockById(id, client) {
        await ensurePayoutColumns();
        const res = await client.query("SELECT * FROM payout_requests WHERE id = $1 FOR UPDATE", [id]);
        return res.rows[0] || null;
    },

    async lockByTransferRef(ref, client) {
        await ensurePayoutColumns();
        const res = await client.query("SELECT * FROM payout_requests WHERE provider_transfer_ref = $1 FOR UPDATE", [ref]);
        return res.rows[0] || null;
    },

    async updateStatus(
        id,
        {
            status,
            rejection_reason = null,
            adminId = null,
            provider_transfer_ref = null,
            reconciliation_status = null,
            raw_provider_response = null
        },
        client = db
    ) {
        await ensurePayoutColumns();
        const res = await client.query(
            `UPDATE payout_requests
             SET status = $2,
                 rejection_reason = COALESCE($3, rejection_reason),
                 processed_by_admin_id = COALESCE($4, processed_by_admin_id),
                 provider_transfer_ref = COALESCE($5, provider_transfer_ref),
                 reconciliation_status = COALESCE($6, reconciliation_status),
                 raw_provider_response = COALESCE($7, raw_provider_response),
                 processed_at = COALESCE(processed_at, CURRENT_TIMESTAMP),
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING *`,
            [
                id,
                status,
                rejection_reason,
                adminId,
                provider_transfer_ref,
                reconciliation_status,
                raw_provider_response ? JSON.stringify(raw_provider_response) : null
            ]
        );
        return res.rows[0] || null;
    }
};

module.exports = PayoutModel;
