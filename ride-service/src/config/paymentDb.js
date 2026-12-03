const { Pool } = require("pg");
require("dotenv").config();

const connectionString = process.env.PAYMENT_DATABASE_URL || "";

let pool = null;
if (connectionString) {
    const useSsl = process.env.PGSSLMODE === "require" || connectionString.includes("sslmode=require");
    pool = new Pool({
        connectionString,
        ...(useSsl && { ssl: { rejectUnauthorized: false } }),
        max: 10,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 2000
    });

    pool.on("error", (err) => {
        console.error("Unexpected error on Payment PostgreSQL client", err);
    });
}

async function applyCancellationPenalty({ userId, rideId, userType, amount }) {
    if (!pool || !amount || amount <= 0) {
        return { charged: false, amount: 0, reason: "no_charge" };
    }

    const client = await pool.connect();
    try {
        await client.query("BEGIN");

        let walletRes = await client.query(
            "SELECT id, current_balance, negative_threshold, is_locked FROM wallets WHERE user_id = $1 FOR UPDATE",
            [userId]
        );
        let wallet = walletRes.rows[0];
        if (!wallet) {
            const negLimit = userType === "driver" ? 1000.00 : 0.00;
            const created = await client.query(
                `INSERT INTO wallets (user_id, user_type, current_balance, negative_threshold)
                 VALUES ($1, $2, 0.00, $3)
                 RETURNING id, current_balance, negative_threshold, is_locked`,
                [userId, userType === "driver" ? "driver" : "passenger", negLimit]
            );
            wallet = created.rows[0];
        }

        const currentBal = Number(wallet.current_balance);
        const maxNegative = Number(wallet.negative_threshold || 0);
        const newBal = Number((currentBal - amount).toFixed(2));

        if (wallet.is_locked || newBal < -maxNegative) {
            await client.query("ROLLBACK");
            return {
                charged: false,
                amount,
                reason: wallet.is_locked ? "wallet_locked" : "insufficient_balance"
            };
        }

        await client.query(
            "UPDATE wallets SET current_balance = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
            [wallet.id, newBal]
        );

        await client.query(
            `INSERT INTO wallet_transactions (
                wallet_id, amount, txn_type, category, balance_before, balance_after, reference_id, description
             ) VALUES ($1, $2, 'debit', 'cancellation_penalty', $3, $4, $5, $6)`,
            [wallet.id, amount, currentBal, newBal, rideId, `Cancellation penalty for ride ${rideId}`]
        );

        await client.query("COMMIT");
        return { charged: true, amount, balance_after: newBal };
    } catch (err) {
        await client.query("ROLLBACK");
        throw err;
    } finally {
        client.release();
    }
}

async function getFinancialSettings() {
    if (!pool) return null;
    try {
        const res = await pool.query("SELECT * FROM platform_financial_settings LIMIT 1");
        return res.rows[0] || null;
    } catch (err) {
        if (["3D000", "42P01", "ECONNREFUSED"].includes(err.code)) {
            return null;
        }
        throw err;
    }
}

async function checkDriverSubscriptionEligibility(driverUserId) {
    const settings = await getFinancialSettings();
    if (!settings || settings.business_model !== "subscription_only") {
        return {
            required: false,
            eligible: true,
            business_model: settings?.business_model || null,
            subscription: null
        };
    }

    const res = await pool.query(
        `SELECT ds.*, sp.max_bookings
         FROM driver_subscriptions ds
         JOIN subscription_plans sp ON ds.plan_id = sp.id
         WHERE ds.driver_user_id = $1
           AND ds.status = 'active'
           AND ds.expires_at > CURRENT_TIMESTAMP
           AND (sp.max_bookings = -1 OR ds.bookings_used < sp.max_bookings)
         ORDER BY ds.expires_at DESC
         LIMIT 1`,
        [driverUserId]
    );
    const sub = res.rows[0] || null;
    return {
        required: true,
        eligible: Boolean(sub),
        business_model: settings.business_model,
        subscription: sub
    };
}

async function settleCompletedRideFinancials({ driverUserId, rideId, agreedFare }) {
    if (!pool || !driverUserId || !rideId) return { commissionCharged: 0, subscriptionUsedIncremented: false };

    const settings = await getFinancialSettings();
    if (!settings) return { commissionCharged: 0, subscriptionUsedIncremented: false };

    const client = await pool.connect();
    let commissionCharged = 0;
    let subscriptionUsedIncremented = false;

    try {
        await client.query("BEGIN");

        const activeSubRes = await client.query(
            `SELECT ds.id
             FROM driver_subscriptions ds
             JOIN subscription_plans sp ON ds.plan_id = sp.id
             WHERE ds.driver_user_id = $1
               AND ds.status = 'active'
               AND ds.expires_at > CURRENT_TIMESTAMP
               AND (sp.max_bookings = -1 OR ds.bookings_used < sp.max_bookings)
             ORDER BY ds.expires_at DESC
             LIMIT 1
             FOR UPDATE OF ds`,
            [driverUserId]
        );
        const activeSub = activeSubRes.rows[0] || null;
        if (activeSub) {
            const subLogRes = await client.query(
                `UPDATE driver_subscriptions
                 SET bookings_used = bookings_used + 1
                 WHERE id = $1
                 RETURNING id`,
                [activeSub.id]
            );
            subscriptionUsedIncremented = Boolean(subLogRes.rows[0]);
        }

        const rate = Number(settings.commission_rate_percent || 0);
        const shouldChargeCommission =
            Number.isFinite(rate) && rate > 0 && Number(agreedFare) > 0 &&
            (settings.business_model === "commission" || (settings.business_model === "hybrid" && !activeSub));

        if (shouldChargeCommission) {
            const dup = await client.query(
                `SELECT 1 FROM wallet_transactions
                 WHERE reference_id = $1 AND category = 'commission_deduction'
                 LIMIT 1`,
                [String(rideId)]
            );
            if (!dup.rows[0]) {
                const fee = Number(((Number(agreedFare) * rate) / 100).toFixed(2));
                if (fee > 0) {
                    let walletRes = await client.query(
                        "SELECT id, current_balance, negative_threshold, is_locked FROM wallets WHERE user_id = $1 FOR UPDATE",
                        [driverUserId]
                    );
                    let wallet = walletRes.rows[0];
                    if (!wallet) {
                        const created = await client.query(
                            `INSERT INTO wallets (user_id, user_type, current_balance, negative_threshold)
                             VALUES ($1, 'driver', 0.00, 1000.00)
                             RETURNING id, current_balance, negative_threshold, is_locked`,
                            [driverUserId]
                        );
                        wallet = created.rows[0];
                    }
                    const currentBal = Number(wallet.current_balance);
                    const newBal = Number((currentBal - fee).toFixed(2));
                    const maxNeg = Number(wallet.negative_threshold || 0);
                    if (!wallet.is_locked && newBal >= -maxNeg) {
                        await client.query(
                            "UPDATE wallets SET current_balance = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
                            [wallet.id, newBal]
                        );
                        await client.query(
                            `INSERT INTO wallet_transactions (
                                wallet_id, amount, txn_type, category, balance_before, balance_after, reference_id, description
                             ) VALUES ($1, $2, 'debit', 'commission_deduction', $3, $4, $5, $6)`,
                            [wallet.id, fee, currentBal, newBal, String(rideId), `Platform commission (${rate}%) for ride ${rideId}`]
                        );
                        commissionCharged = fee;
                    }
                }
            }
        }

        await client.query("COMMIT");
        return { commissionCharged, subscriptionUsedIncremented };
    } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

async function awardRideLoyaltyPoints({ customerUserId, rideId }) {
    if (!pool || !customerUserId || !rideId) return { awarded: false, points: 0 };

    const settings = await getFinancialSettings();
    const points = settings ? Number(settings.loyalty_points_per_ride) : 0;
    if (!Number.isInteger(points) || points <= 0) {
        return { awarded: false, points: 0 };
    }

    const client = await pool.connect();
    try {
        await client.query("BEGIN");

        const existing = await client.query(
            "SELECT id FROM loyalty_transactions WHERE customer_user_id = $1 AND category = 'ride_earn' AND reference_id = $2 LIMIT 1",
            [customerUserId, String(rideId)]
        );
        if (existing.rows[0]) {
            await client.query("COMMIT");
            return { awarded: false, points: 0, duplicate: true };
        }

        await client.query(
            `INSERT INTO customer_loyalty_accounts (customer_user_id, points_balance, lifetime_points_earned)
             VALUES ($1, $2, $2)
             ON CONFLICT (customer_user_id) DO UPDATE SET
                points_balance = customer_loyalty_accounts.points_balance + $2,
                lifetime_points_earned = customer_loyalty_accounts.lifetime_points_earned + $2,
                updated_at = CURRENT_TIMESTAMP`,
            [customerUserId, points]
        );

        await client.query(
            `INSERT INTO loyalty_transactions (customer_user_id, points, category, reference_id)
             VALUES ($1, $2, 'ride_earn', $3)`,
            [customerUserId, points, String(rideId)]
        );

        await client.query("COMMIT");
        return { awarded: true, points };
    } catch (err) {
        await client.query("ROLLBACK");
        throw err;
    } finally {
        client.release();
    }
}

module.exports = {
    pool,
    getFinancialSettings,
    checkDriverSubscriptionEligibility,
    settleCompletedRideFinancials,
    applyCancellationPenalty,
    awardRideLoyaltyPoints
};
