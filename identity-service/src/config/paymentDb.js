const { Pool } = require("pg");
require("dotenv").config();
const db = require("./db");

const APP_SETTINGS_KEY = "sasti-sawari-app-settings";
const connectionString = String(process.env.PAYMENT_DATABASE_URL || "").trim();

const paymentPool = connectionString
    ? new Pool({
        connectionString,
        ...(connectionString.includes("sslmode=require") && { ssl: { rejectUnauthorized: false } }),
        max: 5,
        connectionTimeoutMillis: 2000
    })
    : null;

if (paymentPool) {
    paymentPool.on("error", (err) => {
        console.error("Unexpected error on idle paymentDb client", err);
    });
}

function createPaymentError(message, statusCode = 503) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

function query(text, params) {
    if (!paymentPool) {
        return Promise.reject(createPaymentError("PAYMENT_DATABASE_URL is not configured", 503));
    }
    return paymentPool.query(text, params);
}

async function getWalletNegativeThresholds(paymentClient, { forShare = false } = {}) {
    if (!paymentPool || !paymentClient) {
        throw createPaymentError("PAYMENT_DATABASE_URL is not configured; cannot resolve wallet thresholds", 503);
    }

    const lockClause = forShare ? " FOR SHARE" : "";
    const res = await paymentClient.query(
        `SELECT driver_negative_threshold, passenger_negative_threshold
         FROM platform_financial_settings
         LIMIT 1${lockClause}`
    );
    const row = res.rows[0];
    if (!row) {
        throw createPaymentError(
            "Platform financial settings are not configured in Payment DB; cannot determine wallet negative threshold",
            503
        );
    }

    const driverLimit = Number(row.driver_negative_threshold);
    const passengerLimit = Number(row.passenger_negative_threshold);
    if (!Number.isFinite(driverLimit) || driverLimit < 0 || !Number.isFinite(passengerLimit) || passengerLimit < 0) {
        throw createPaymentError("Wallet negative thresholds are invalid in platform financial settings", 503);
    }

    return {
        driver_negative_threshold: Number(driverLimit.toFixed(2)),
        passenger_negative_threshold: Number(passengerLimit.toFixed(2))
    };
}

async function resolveAuthoritativeUserVerification(userId) {
    const res = await db.query(
        "SELECT id, is_driver_verified FROM users WHERE id = $1 LIMIT 1",
        [userId]
    );
    const row = res.rows[0];
    if (!row) {
        throw createPaymentError("User not found in Identity DB; cannot initialize wallet", 404);
    }
    return row.is_driver_verified === true;
}

async function createOrLockWalletInPaymentTx({ paymentClient, userId, isDriverVerified }) {
    // Global lock order: always acquire platform_financial_settings FOR SHARE before locking wallets
    const thresholds = await getWalletNegativeThresholds(paymentClient, { forShare: true });

    let walletRes = await paymentClient.query(
        `SELECT id, current_balance, negative_threshold, is_locked
         FROM wallets
         WHERE user_id = $1
         FOR UPDATE`,
        [userId]
    );
    let wallet = walletRes.rows[0];
    if (wallet) return wallet;

    const userType = isDriverVerified === true ? "driver" : "passenger";
    const negativeThreshold = userType === "driver"
        ? thresholds.driver_negative_threshold
        : thresholds.passenger_negative_threshold;

    const insertRes = await paymentClient.query(
        `INSERT INTO wallets (user_id, user_type, current_balance, negative_threshold)
         VALUES ($1, $2, 0.00, $3)
         ON CONFLICT (user_id) DO NOTHING
         RETURNING id, current_balance, negative_threshold, is_locked`,
        [userId, userType, negativeThreshold]
    );
    wallet = insertRes.rows[0];
    if (!wallet) {
        walletRes = await paymentClient.query(
            `SELECT id, current_balance, negative_threshold, is_locked
             FROM wallets
             WHERE user_id = $1
             FOR UPDATE`,
            [userId]
        );
        wallet = walletRes.rows[0];
    }
    if (!wallet) {
        throw createPaymentError(`Wallet record missing for user ${userId}`, 500);
    }
    return wallet;
}

/**
 * Credits the referrer's wallet with the configured flat `referCredit` signup bonus.
 * Never throws so authentication/registration succeeds even if wallet crediting fails.
 */
async function awardSignupReferralCredit({ referrer, newUser }) {
    if (!referrer?.id || !newUser?.id) {
        return { awarded: false, reason: "invalid_users" };
    }

    const referrerId = String(referrer.id).trim().toLowerCase();
    const newUserId = String(newUser.id).trim().toLowerCase();
    if (referrerId === newUserId) {
        return { awarded: false, reason: "self_referral" };
    }

    if (!paymentPool) {
        console.warn("Skipping signup referral reward: PAYMENT_DATABASE_URL is not configured");
        return { awarded: false, reason: "payment_db_unconfigured" };
    }

    let client;
    try {
        const settingRes = await db.query(
            "SELECT value FROM dashboard_settings WHERE key = $1 LIMIT 1",
            [APP_SETTINGS_KEY]
        );
        const rawAmount = Number(settingRes.rows[0]?.value?.referCredit);
        if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
            return { awarded: false, reason: "disabled_or_zero" };
        }
        const creditAmount = Number(rawAmount.toFixed(2));
        const referenceId = `signup:${newUserId}`;
        const isDriverVerified = await resolveAuthoritativeUserVerification(referrerId);

        client = await paymentPool.connect();
        await client.query("BEGIN");

        const existingTxn = await client.query(
            `SELECT id
             FROM wallet_transactions
             WHERE category = 'passenger_referral_reward' AND reference_id = $1
             LIMIT 1`,
            [referenceId]
        );
        if (existingTxn.rows[0]) {
            await client.query("COMMIT");
            return { awarded: false, duplicate: true };
        }

        const wallet = await createOrLockWalletInPaymentTx({
            paymentClient: client,
            userId: referrerId,
            isDriverVerified
        });

        if (wallet.is_locked) {
            throw new Error(`Referrer wallet ${wallet.id} is locked`);
        }

        const balanceBefore = Number(wallet.current_balance || 0);
        const balanceAfter = Number((balanceBefore + creditAmount).toFixed(2));

        await client.query(
            "UPDATE wallets SET current_balance = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
            [wallet.id, balanceAfter]
        );
        await client.query(
            `INSERT INTO wallet_transactions (
                wallet_id, amount, txn_type, category, balance_before, balance_after, reference_id, description
             ) VALUES (
                $1, $2, 'credit', 'passenger_referral_reward', $3, $4, $5, $6
             )`,
            [
                wallet.id,
                creditAmount,
                balanceBefore,
                balanceAfter,
                referenceId,
                `Signup referral bonus for inviting user ${newUserId}`
            ]
        );

        await client.query("COMMIT");
        return {
            awarded: true,
            amount: creditAmount,
            balance_after: balanceAfter,
            reference_id: referenceId
        };
    } catch (err) {
        if (client) {
            await client.query("ROLLBACK").catch(() => {});
        }
        console.error(`Failed to credit signup referral reward for user ${newUserId}:`, err.message);
        return { awarded: false, error: err.message };
    } finally {
        if (client) {
            client.release();
        }
    }
}

/**
 * Synchronizes an existing wallet's user_type and negative_threshold after driver approval
 * or explicit verification revocation. Always acquires platform_financial_settings FOR SHARE
 * before locking wallets, re-reads latest authoritative verification inside the serialized lock
 * when resolveLatestSyncState is supplied, never creates a missing wallet, and never alters
 * current_balance or is_locked.
 */
async function syncDriverWalletThreshold({ userId, targetRole = null, resolveLatestSyncState = null }) {
    if (!paymentPool) {
        throw createPaymentError("PAYMENT_DATABASE_URL is not configured; cannot synchronize driver wallet threshold", 503);
    }
    if (targetRole !== null && !["driver", "passenger"].includes(targetRole)) {
        throw createPaymentError(`Invalid target wallet role '${targetRole}'`, 400);
    }
    if (typeof resolveLatestSyncState !== "function" && !targetRole) {
        throw createPaymentError("Authoritative verification resolver or targetRole is required", 400);
    }

    const normalizedUserId = String(userId || "").trim().toLowerCase();
    const client = await paymentPool.connect();
    try {
        await client.query("BEGIN");

        // Global lock order: platform_financial_settings FOR SHARE first, then per-user sync & wallet row lock
        const thresholds = await getWalletNegativeThresholds(client, { forShare: true });

        await client.query(
            "SELECT pg_advisory_xact_lock(hashtext('wallet_sync:' || $1::text))",
            [normalizedUserId]
        );

        const walletRes = await client.query(
            "SELECT id, user_type, negative_threshold FROM wallets WHERE user_id = $1 FOR UPDATE",
            [normalizedUserId]
        );
        const wallet = walletRes.rows[0];

        let effectiveRole = targetRole;
        let syncVersion = null;
        if (typeof resolveLatestSyncState === "function") {
            const latest = await resolveLatestSyncState();
            if (!latest) {
                await client.query("COMMIT");
                return { synced: false, skipped: true, reason: "profile_not_found" };
            }
            effectiveRole = latest.isVerified === true ? "driver" : "passenger";
            syncVersion = latest.syncVersion != null ? Number(latest.syncVersion) : null;
        }

        if (!wallet) {
            await client.query("COMMIT");
            return {
                synced: true,
                walletExists: false,
                updated: false,
                user_type: effectiveRole,
                syncVersion
            };
        }

        const nextThreshold = effectiveRole === "driver"
            ? thresholds.driver_negative_threshold
            : thresholds.passenger_negative_threshold;

        const updateRes = await client.query(
            `UPDATE wallets
             SET user_type = $2,
                 negative_threshold = $3,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
               AND (user_type IS DISTINCT FROM $2 OR negative_threshold IS DISTINCT FROM $3)
             RETURNING id`,
            [wallet.id, effectiveRole, nextThreshold]
        );

        await client.query("COMMIT");
        return {
            synced: true,
            walletExists: true,
            updated: Boolean(updateRes.rows[0]),
            user_type: effectiveRole,
            negative_threshold: nextThreshold,
            syncVersion
        };
    } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

/**
 * Batch wallet balance lookup for admin list endpoints (one query, not one per user).
 * Returns a plain object keyed by user id. Users without a wallet are left out, so
 * callers fall back to 0. Never throws: if the Payment DB is unavailable the admin
 * list still loads, with 0 balances.
 */
async function getWalletBalancesByUserIds(userIds = []) {
    if (!paymentPool) return {};

    const ids = [...new Set((userIds || []).filter(Boolean).map((id) => String(id)))];
    if (ids.length === 0) return {};

    try {
        const res = await query(
            "SELECT user_id, current_balance FROM wallets WHERE user_id::text = ANY($1::text[])",
            [ids]
        );
        return res.rows.reduce((balances, row) => {
            balances[String(row.user_id)] = Number(row.current_balance || 0);
            return balances;
        }, {});
    } catch (err) {
        console.error("Failed to load wallet balances for admin list:", err.message);
        return {};
    }
}

/**
 * Batch loyalty points lookup for admin list endpoints (one query, not one per user).
 * Returns a plain object keyed by user id. Customers without a loyalty account are
 * left out, so callers fall back to 0. Never throws: if the Payment DB is unavailable
 * the admin list still loads, with 0 points.
 */
async function getLoyaltyPointsByUserIds(userIds = []) {
    if (!paymentPool) return {};

    const ids = [...new Set((userIds || []).filter(Boolean).map((id) => String(id)))];
    if (ids.length === 0) return {};

    try {
        const res = await query(
            "SELECT customer_user_id, points_balance FROM customer_loyalty_accounts WHERE customer_user_id::text = ANY($1::text[])",
            [ids]
        );
        return res.rows.reduce((points, row) => {
            points[String(row.customer_user_id)] = Number(row.points_balance || 0);
            return points;
        }, {});
    } catch (err) {
        console.error("Failed to load loyalty points for admin list:", err.message);
        return {};
    }
}

/**
 * Credits a user's wallet for Admin dashboard top-ups using authoritative verification status
 * and centrally configured negative_threshold on wallet initialization.
 */
async function creditUserWalletAdmin({ userId, amount, description }) {
    if (!paymentPool) {
        throw createPaymentError("PAYMENT_DATABASE_URL is not configured", 503);
    }
    const creditAmount = Number(amount);
    if (!Number.isFinite(creditAmount) || creditAmount <= 0) {
        throw createPaymentError("Valid amount is required", 400);
    }

    const isDriverVerified = await resolveAuthoritativeUserVerification(userId);
    const client = await paymentPool.connect();
    try {
        await client.query("BEGIN");

        const wallet = await createOrLockWalletInPaymentTx({
            paymentClient: client,
            userId,
            isDriverVerified
        });

        const balanceBefore = Number(wallet.current_balance || 0);
        const balanceAfter = Number((balanceBefore + creditAmount).toFixed(2));

        await client.query(
            "UPDATE wallets SET current_balance = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
            [wallet.id, balanceAfter]
        );
        await client.query(
            `INSERT INTO wallet_transactions (wallet_id, amount, txn_type, category, balance_before, balance_after, description, authorized_by_admin_id)
             VALUES ($1, $2, 'credit', 'admin_manual_adjustment', $3, $4, $5, $6)`,
            [wallet.id, creditAmount, balanceBefore, balanceAfter, description, null]
        );

        await client.query("COMMIT");
        return balanceAfter;
    } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

module.exports = {
    pool: paymentPool,
    query,
    awardSignupReferralCredit,
    syncDriverWalletThreshold,
    creditUserWalletAdmin,
    getWalletBalancesByUserIds,
    getLoyaltyPointsByUserIds
};
