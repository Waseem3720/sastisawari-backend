const db = require("../config/db");
const { decryptSecret } = require("../utils/secretCrypto");

function decryptGatewayRow(row) {
    if (!row) return null;
    return {
        ...row,
        password_hash: decryptSecret(row.password_hash),
        integrity_salt: decryptSecret(row.integrity_salt)
    };
}

const GatewayModel = {
    async getGatewayConfig(gateway) {
        const res = await db.query(
            "SELECT * FROM payment_gateway_configs WHERE gateway = $1 AND is_active = TRUE",
            [gateway]
        );
        return decryptGatewayRow(res.rows[0] || null);
    },

    async getGatewayConfigRaw(gateway) {
        const res = await db.query(
            "SELECT * FROM payment_gateway_configs WHERE gateway = $1 LIMIT 1",
            [gateway]
        );
        return decryptGatewayRow(res.rows[0] || null);
    },

    async findCompletedByRef(gateway, gatewayTxnRef, client = db) {
        const res = await client.query(
            `SELECT * FROM payment_transactions
             WHERE gateway = $1 AND gateway_txn_ref = $2 AND status = 'completed'
             LIMIT 1`,
            [gateway, gatewayTxnRef]
        );
        return res.rows[0] || null;
    },

    async findByTxnRef(gateway, gatewayTxnRef, client = db) {
        const res = await client.query(
            `SELECT * FROM payment_transactions
             WHERE gateway = $1 AND gateway_txn_ref = $2
             ORDER BY created_at DESC
             LIMIT 1`,
            [gateway, gatewayTxnRef]
        );
        return res.rows[0] || null;
    },

    async findByTxnRefOnly(txnRef, client = db) {
        const res = await client.query(
            `SELECT * FROM payment_transactions
             WHERE gateway_txn_ref = $1
             ORDER BY created_at DESC
             LIMIT 1`,
            [txnRef]
        );
        return res.rows[0] || null;
    },

    async lockByTxnRef(gateway, gatewayTxnRef, client) {
        const res = await client.query(
            `SELECT * FROM payment_transactions
             WHERE gateway = $1 AND gateway_txn_ref = $2
             ORDER BY created_at DESC
             LIMIT 1
             FOR UPDATE`,
            [gateway, gatewayTxnRef]
        );
        return res.rows[0] || null;
    },

    async lockById(id, client) {
        const res = await client.query(
            `SELECT * FROM payment_transactions WHERE id = $1 FOR UPDATE`,
            [id]
        );
        return res.rows[0] || null;
    },

    async logPayment({ ride_id = null, user_id, gateway, amount, gateway_txn_ref = null, status = "pending", raw_response = null }, client = db) {
        const res = await client.query(
            `INSERT INTO payment_transactions (
                ride_id, user_id, gateway, amount, gateway_txn_ref, status, raw_gateway_response
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING *`,
            [ride_id, user_id, gateway, amount, gateway_txn_ref, status, raw_response ? JSON.stringify(raw_response) : null]
        );
        return res.rows[0];
    },

    async updatePaymentStatus(id, status, gateway_txn_ref = null, raw_response = null, client = db) {
        const res = await client.query(
            `UPDATE payment_transactions
             SET status = $2,
                 gateway_txn_ref = COALESCE($3, gateway_txn_ref),
                 raw_gateway_response = COALESCE($4, raw_gateway_response),
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING *`,
            [id, status, gateway_txn_ref, raw_response ? JSON.stringify(raw_response) : null]
        );
        return res.rows[0] || null;
    }
};

module.exports = GatewayModel;
