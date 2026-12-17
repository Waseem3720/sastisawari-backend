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

let bankTableEnsured = false;
async function ensureBankTable() {
    if (bankTableEnsured) return;
    bankTableEnsured = true;
    try {
        await db.query(`CREATE TABLE IF NOT EXISTS driver_bank_accounts (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            driver_user_id UUID UNIQUE NOT NULL,
            bank_name VARCHAR(100) NOT NULL,
            account_title VARCHAR(100) NOT NULL,
            account_number VARCHAR(50),
            iban VARCHAR(50),
            branch VARCHAR(120),
            is_verified BOOLEAN DEFAULT FALSE,
            verified_by_admin_id UUID,
            verified_at TIMESTAMP WITH TIME ZONE,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        )`);
    } catch {
        // Ignore if database not ready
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
    },

    async getBankAccountByUserId(driverUserId) {
        await ensureBankTable();
        const res = await db.query(
            `SELECT id, driver_user_id, bank_name, account_title, account_number,
                    iban, branch, is_verified, verified_at, created_at, updated_at
             FROM driver_bank_accounts
             WHERE driver_user_id = $1
             LIMIT 1`,
            [driverUserId]
        );
        return res.rows[0] || null;
    },

    async upsertBankAccount({ driver_user_id, bank_name, account_title, account_number = null, iban = null, branch = null }) {
        await ensureBankTable();
        const res = await db.query(
            `INSERT INTO driver_bank_accounts (
                driver_user_id, bank_name, account_title, account_number, iban, branch, is_verified
             ) VALUES ($1, $2, $3, $4, $5, $6, FALSE)
             ON CONFLICT (driver_user_id) DO UPDATE SET
                bank_name = EXCLUDED.bank_name,
                account_title = EXCLUDED.account_title,
                account_number = EXCLUDED.account_number,
                iban = EXCLUDED.iban,
                branch = EXCLUDED.branch,
                is_verified = CASE
                    WHEN driver_bank_accounts.bank_name IS DISTINCT FROM EXCLUDED.bank_name
                      OR driver_bank_accounts.account_title IS DISTINCT FROM EXCLUDED.account_title
                      OR driver_bank_accounts.account_number IS DISTINCT FROM EXCLUDED.account_number
                      OR driver_bank_accounts.iban IS DISTINCT FROM EXCLUDED.iban
                      OR driver_bank_accounts.branch IS DISTINCT FROM EXCLUDED.branch
                    THEN FALSE
                    ELSE driver_bank_accounts.is_verified
                END,
                verified_by_admin_id = CASE
                    WHEN driver_bank_accounts.bank_name IS DISTINCT FROM EXCLUDED.bank_name
                      OR driver_bank_accounts.account_title IS DISTINCT FROM EXCLUDED.account_title
                      OR driver_bank_accounts.account_number IS DISTINCT FROM EXCLUDED.account_number
                      OR driver_bank_accounts.iban IS DISTINCT FROM EXCLUDED.iban
                      OR driver_bank_accounts.branch IS DISTINCT FROM EXCLUDED.branch
                    THEN NULL
                    ELSE driver_bank_accounts.verified_by_admin_id
                END,
                verified_at = CASE
                    WHEN driver_bank_accounts.bank_name IS DISTINCT FROM EXCLUDED.bank_name
                      OR driver_bank_accounts.account_title IS DISTINCT FROM EXCLUDED.account_title
                      OR driver_bank_accounts.account_number IS DISTINCT FROM EXCLUDED.account_number
                      OR driver_bank_accounts.iban IS DISTINCT FROM EXCLUDED.iban
                      OR driver_bank_accounts.branch IS DISTINCT FROM EXCLUDED.branch
                    THEN NULL
                    ELSE driver_bank_accounts.verified_at
                END,
                updated_at = CURRENT_TIMESTAMP
             RETURNING id, driver_user_id, bank_name, account_title, account_number,
                       iban, branch, is_verified, verified_at, created_at, updated_at`,
            [driver_user_id, bank_name, account_title, account_number, iban, branch]
        );
        return res.rows[0];
    },

    async listPayoutsByDriverUserId(driverUserId, { limit = 20 } = {}) {
        await ensurePayoutColumns();
        const res = await db.query(
            `SELECT id, amount, payout_method, bank_name, account_title, account_number_iban,
                    status, rejection_reason, processed_at, created_at
             FROM payout_requests
             WHERE driver_user_id = $1
             ORDER BY created_at DESC
             LIMIT $2`,
            [driverUserId, limit]
        );
        return res.rows;
    }
};

module.exports = PayoutModel;
