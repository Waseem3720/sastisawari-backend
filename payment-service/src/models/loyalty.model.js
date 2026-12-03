const db = require("../config/db");

const LoyaltyModel = {
    async getOrCreateAccount(customerUserId) {
        const existing = await db.query(
            "SELECT * FROM customer_loyalty_accounts WHERE customer_user_id = $1",
            [customerUserId]
        );
        if (existing.rows[0]) return existing.rows[0];

        const res = await db.query(
            `INSERT INTO customer_loyalty_accounts (customer_user_id, points_balance)
             VALUES ($1, 0)
             RETURNING *`,
            [customerUserId]
        );
        return res.rows[0];
    },

    async addPoints(customerUserId, points, category, referenceId = null) {
        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            // 1. Update points balance
            const accRes = await client.query(
                `INSERT INTO customer_loyalty_accounts (customer_user_id, points_balance, lifetime_points_earned)
                 VALUES ($1, $2, $2)
                 ON CONFLICT (customer_user_id) DO UPDATE SET
                    points_balance = customer_loyalty_accounts.points_balance + $2,
                    lifetime_points_earned = customer_loyalty_accounts.lifetime_points_earned + $2,
                    updated_at = CURRENT_TIMESTAMP
                 RETURNING *`,
                [customerUserId, points]
            );

            // 2. Insert loyalty ledger
            await client.query(
                `INSERT INTO loyalty_transactions (customer_user_id, points, category, reference_id)
                 VALUES ($1, $2, $3, $4)`,
                [customerUserId, points, category, referenceId]
            );

            await client.query("COMMIT");
            return accRes.rows[0];
        } catch (err) {
            await client.query("ROLLBACK");
            throw err;
        } finally {
            client.release();
        }
    },

    async redeemPoints(customerUserId, pointsToRedeem, externalClient = null) {
        const ownsTransaction = !externalClient;
        const client = externalClient || await db.pool.connect();
        try {
            if (ownsTransaction) {
                await client.query("BEGIN");
            }

            const accRes = await client.query(
                "SELECT * FROM customer_loyalty_accounts WHERE customer_user_id = $1 FOR UPDATE",
                [customerUserId]
            );
            const acc = accRes.rows[0];

            if (!acc || acc.points_balance < pointsToRedeem) {
                throw new Error("Insufficient loyalty points balance");
            }

            // Deduct points
            const updatedAccRes = await client.query(
                `UPDATE customer_loyalty_accounts
                 SET points_balance = points_balance - $2,
                     lifetime_points_redeemed = lifetime_points_redeemed + $2,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE customer_user_id = $1
                 RETURNING *`,
                [customerUserId, pointsToRedeem]
            );

            await client.query(
                `INSERT INTO loyalty_transactions (customer_user_id, points, category)
                 VALUES ($1, $2, 'wallet_conversion')`,
                [customerUserId, -pointsToRedeem]
            );

            if (ownsTransaction) {
                await client.query("COMMIT");
            }
            return updatedAccRes.rows[0];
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
    }
};

module.exports = LoyaltyModel;
