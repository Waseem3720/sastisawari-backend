const db = require("../config/db");
const identityDb = require("../config/identityDb");
const SettingsModel = require("./settings.model");

async function resolveNewWalletConfig(userId, thresholds) {
    // Require authoritative verification status from Identity DB; never fall back to passenger/stale role
    const resolvedType = await identityDb.getAuthoritativeWalletRole(userId);
    const negativeThreshold = resolvedType === "driver"
        ? thresholds.driver_negative_threshold
        : thresholds.passenger_negative_threshold;

    return { resolvedType, negativeThreshold };
}

const WalletModel = {
    // Get or initialize digital wallet for user
    async getOrCreateWallet(userId) {
        const existing = await db.query("SELECT * FROM wallets WHERE user_id = $1", [userId]);
        if (existing.rows[0]) return existing.rows[0];

        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");
            // Global lock order: always acquire platform_financial_settings FOR SHARE before locking wallets
            const thresholds = await SettingsModel.getWalletNegativeThresholds(client, { forShare: true });

            const lockedExisting = await client.query(
                "SELECT * FROM wallets WHERE user_id = $1 FOR UPDATE",
                [userId]
            );
            if (lockedExisting.rows[0]) {
                await client.query("COMMIT");
                return lockedExisting.rows[0];
            }

            const { resolvedType, negativeThreshold } = await resolveNewWalletConfig(userId, thresholds);

            const insertRes = await client.query(
                `INSERT INTO wallets (user_id, user_type, current_balance, negative_threshold)
                 VALUES ($1, $2, 0.00, $3)
                 ON CONFLICT (user_id) DO NOTHING
                 RETURNING *`,
                [userId, resolvedType, negativeThreshold]
            );

            let wallet = insertRes.rows[0];
            if (!wallet) {
                const retryRes = await client.query("SELECT * FROM wallets WHERE user_id = $1", [userId]);
                wallet = retryRes.rows[0];
            }

            await client.query("COMMIT");
            return wallet;
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    },

    async getWalletByUserId(userId) {
        const res = await db.query("SELECT * FROM wallets WHERE user_id = $1", [userId]);
        return res.rows[0] || null;
    },

    // Lock an existing wallet row FOR UPDATE inside an active transaction, lazily creating a 0.00 wallet if missing
    async lockOrCreateWalletInTx(userId, externalClient, { prelockedThresholds = null } = {}) {
        if (!externalClient) {
            throw new Error("Transaction client is required to lock wallet");
        }
        // Global lock order: acquire platform_financial_settings FOR SHARE once before locking any wallets
        const thresholds = prelockedThresholds || await SettingsModel.getWalletNegativeThresholds(externalClient, { forShare: true });

        const walletRes = await externalClient.query(
            "SELECT id, user_id, user_type, current_balance, negative_threshold, is_locked FROM wallets WHERE user_id = $1 FOR UPDATE",
            [userId]
        );

        let wallet = walletRes.rows[0];
        if (!wallet) {
            const { resolvedType, negativeThreshold } = await resolveNewWalletConfig(userId, thresholds);
            const createRes = await externalClient.query(
                `INSERT INTO wallets (user_id, user_type, current_balance, negative_threshold)
                 VALUES ($1, $2, 0.00, $3)
                 ON CONFLICT (user_id) DO NOTHING
                 RETURNING id, user_id, user_type, current_balance, negative_threshold, is_locked`,
                [userId, resolvedType, negativeThreshold]
            );
            wallet = createRes.rows[0];
            if (!wallet) {
                const retryRes = await externalClient.query(
                    "SELECT id, user_id, user_type, current_balance, negative_threshold, is_locked FROM wallets WHERE user_id = $1 FOR UPDATE",
                    [userId]
                );
                wallet = retryRes.rows[0];
            }
        }

        return wallet;
    },

    // Strict Double-Entry Ledger Modification with Row-Level Pessimistic Locking
    async modifyBalance({
        userId,
        amount,
        txn_type, // 'credit' or 'debit'
        category,
        reference_id = null,
        description,
        authorized_by_admin_id = null,
        client: externalClient = null,
        prelockedThresholds = null,
        prelockedWallet = null
    }) {
        if ((prelockedThresholds || prelockedWallet) && !externalClient) {
            throw new Error("External transaction client is required when reusing prelocked state");
        }

        const ownsTransaction = !externalClient;
        const client = externalClient || await db.pool.connect();
        try {
            if (ownsTransaction) {
                await client.query("BEGIN");
            }

            let wallet = prelockedWallet || null;
            if (!wallet) {
                // Global lock order: always acquire platform_financial_settings FOR SHARE before locking wallets
                const thresholds = prelockedThresholds || await SettingsModel.getWalletNegativeThresholds(client, { forShare: true });

                // Row-level lock (prevents double-spending or race condition)
                const walletRes = await client.query(
                    "SELECT id, current_balance, negative_threshold, is_locked FROM wallets WHERE user_id = $1 FOR UPDATE",
                    [userId]
                );

                wallet = walletRes.rows[0];
                if (!wallet) {
                    const { resolvedType, negativeThreshold } = await resolveNewWalletConfig(userId, thresholds);
                    const createRes = await client.query(
                        `INSERT INTO wallets (user_id, user_type, current_balance, negative_threshold)
                         VALUES ($1, $2, 0.00, $3)
                         ON CONFLICT (user_id) DO NOTHING
                         RETURNING id, current_balance, negative_threshold, is_locked`,
                        [userId, resolvedType, negativeThreshold]
                    );
                    wallet = createRes.rows[0];
                    if (!wallet) {
                        const retryRes = await client.query(
                            "SELECT id, current_balance, negative_threshold, is_locked FROM wallets WHERE user_id = $1 FOR UPDATE",
                            [userId]
                        );
                        wallet = retryRes.rows[0];
                    }
                }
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
