const db = require("../config/db");

const WalletModel = {
    // Get or initialize digital wallet for user
    async getOrCreateWallet(userId, userType = "passenger") {
        const existing = await db.query("SELECT * FROM wallets WHERE user_id = $1", [userId]);
        if (existing.rows[0]) return existing.rows[0];

        const negativeThreshold = userType === "driver" ? 1000.00 : 0.00;

        const res = await db.query(
            `INSERT INTO wallets (user_id, user_type, current_balance, negative_threshold)
             VALUES ($1, $2, 0.00, $3)
             RETURNING *`,
            [userId, userType, negativeThreshold]
        );
        return res.rows[0];
    },

    async getWalletByUserId(userId) {
        const res = await db.query("SELECT * FROM wallets WHERE user_id = $1", [userId]);
        return res.rows[0] || null;
    },

    // Strict Double-Entry Ledger Modification with Row-Level Pessimistic Locking
    async modifyBalance({
        userId,
        user_type = "passenger",
        amount,
        txn_type, // 'credit' or 'debit'
        category,
        reference_id = null,
        description,
        authorized_by_admin_id = null,
        client: externalClient = null
    }) {
        const ownsTransaction = !externalClient;
        const client = externalClient || await db.pool.connect();
        try {
            if (ownsTransaction) {
                await client.query("BEGIN");
            }

            // Row-level lock (prevents double-spending or race condition)
            const walletRes = await client.query(
                "SELECT id, current_balance, negative_threshold, is_locked FROM wallets WHERE user_id = $1 FOR UPDATE",
                [userId]
            );

            let wallet = walletRes.rows[0];
            if (!wallet) {
                const resolvedType = user_type === "driver" ? "driver" : "passenger";
                const negativeThreshold = resolvedType === "driver" ? 1000.00 : 0.00;
                const createRes = await client.query(
                    `INSERT INTO wallets (user_id, user_type, current_balance, negative_threshold)
                     VALUES ($1, $2, 0.00, $3) RETURNING *`,
                    [userId, resolvedType, negativeThreshold]
                );
                wallet = createRes.rows[0];
            }

            if (wallet.is_locked) {
                throw new Error("Wallet is locked. Please contact support.");
            }

            const currentBal = Number(wallet.current_balance);
            const delta = Number(amount);

            if (!Number.isFinite(delta) || delta <= 0) {
                throw new Error("Transaction amount must be strictly greater than zero");
            }

            let newBal = currentBal;
            if (txn_type === "credit") {
                newBal = Number((currentBal + delta).toFixed(2));
            } else if (txn_type === "debit") {
                newBal = Number((currentBal - delta).toFixed(2));
                const maxNegative = Number(wallet.negative_threshold || 0);

                // Balance validation check against negative overdraft threshold
                if (newBal < -maxNegative) {
                    throw new Error(`Insufficient wallet balance. Limit exceeded (Max overdraft: Rs ${maxNegative}).`);
                }
            } else {
                throw new Error("Invalid transaction type. Must be 'credit' or 'debit'.");
            }

            // 1. Update wallet balance
            await client.query(
                "UPDATE wallets SET current_balance = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
                [wallet.id, newBal]
            );

            // 2. Insert immutable ledger entry
            const txnRes = await client.query(
                `INSERT INTO wallet_transactions (
                    wallet_id, amount, txn_type, category, balance_before, balance_after,
                    reference_id, description, authorized_by_admin_id
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                RETURNING *`,
                [
                    wallet.id, delta, txn_type, category, currentBal, newBal,
                    reference_id, description, authorized_by_admin_id
                ]
            );

            if (ownsTransaction) {
                await client.query("COMMIT");
            }
            return {
                wallet_id: wallet.id,
                balance_before: currentBal,
                balance_after: newBal,
                transaction: txnRes.rows[0]
            };
        } catch (err) {
            if (ownsTransaction) {
                await client.query("ROLLBACK");
            }
            throw err;
        } finally {
            if (ownsTransaction) {
                client.release();
            }
        }
    },

    async getTransactions(walletId, { limit = 20, offset = 0, category = null }) {
        let query = "SELECT * FROM wallet_transactions WHERE wallet_id = $1";
        const params = [walletId];

        if (category) {
            params.push(category);
            query += ` AND category = $${params.length}`;
        }

        query += ` ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
        params.push(limit, offset);

        const res = await db.query(query, params);
        return res.rows;
    }
};

module.exports = WalletModel;
