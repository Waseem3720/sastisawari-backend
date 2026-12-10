const { Pool } = require("pg");
require("dotenv").config();
const identityDb = require("./identityDb");

// SastiSawari supports only the subscription-only business model.
// Per-ride commission is disabled; a stored commission or hybrid value is not honored.
const SUPPORTED_BUSINESS_MODEL = "subscription_only";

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

async function getWalletNegativeThresholdsInTx(client) {
    const res = await client.query(
        `SELECT driver_negative_threshold, passenger_negative_threshold
         FROM platform_financial_settings
         LIMIT 1
         FOR SHARE`
    );
    const row = res.rows[0];
    if (!row) {
        throw createSettlementError(
            "Platform financial settings are not configured in Payment DB",
            "FINANCIAL_SETTINGS_MISSING",
            503
        );
    }
    const driverLimit = Number(row.driver_negative_threshold);
    const passengerLimit = Number(row.passenger_negative_threshold);
    if (!Number.isFinite(driverLimit) || driverLimit < 0 || !Number.isFinite(passengerLimit) || passengerLimit < 0) {
        throw createSettlementError(
            "Wallet negative thresholds are invalid in platform financial settings",
            "INVALID_FINANCIAL_SETTINGS",
            503
        );
    }
    return {
        driver_negative_threshold: Number(driverLimit.toFixed(2)),
        passenger_negative_threshold: Number(passengerLimit.toFixed(2))
    };
}

async function resolveAuthoritativeWalletType(userId) {
    const normalizedUserId = String(userId || "").trim().toLowerCase();
    let eligibility;
    try {
        eligibility = await identityDb.findDriverEligibility(normalizedUserId);
    } catch (err) {
        throw createSettlementError(
            `Unable to verify authoritative user role from Identity DB: ${err.message}`,
            "IDENTITY_DB_UNAVAILABLE",
            503
        );
    }
    if (!eligibility) {
        throw createSettlementError(
            `User ${normalizedUserId} not found in Identity DB; cannot initialize wallet`,
            "USER_NOT_FOUND",
            404
        );
    }
    return eligibility.is_driver_verified === true ? "driver" : "passenger";
}

async function lockOrCreateWalletInTx(client, userId) {
    const normalizedUserId = String(userId || "").trim().toLowerCase();

    // Global lock order: always acquire platform_financial_settings FOR SHARE before locking wallets
    const thresholds = await getWalletNegativeThresholdsInTx(client);

    let walletRes = await client.query(
        "SELECT id, current_balance, negative_threshold, is_locked FROM wallets WHERE user_id = $1 FOR UPDATE",
        [normalizedUserId]
    );
    let wallet = walletRes.rows[0];
    if (wallet) return wallet;

    const resolvedType = await resolveAuthoritativeWalletType(normalizedUserId);
    const negativeThreshold = resolvedType === "driver"
        ? thresholds.driver_negative_threshold
        : thresholds.passenger_negative_threshold;

    const created = await client.query(
        `INSERT INTO wallets (user_id, user_type, current_balance, negative_threshold)
         VALUES ($1, $2, 0.00, $3)
         ON CONFLICT (user_id) DO NOTHING
         RETURNING id, current_balance, negative_threshold, is_locked`,
        [normalizedUserId, resolvedType, negativeThreshold]
    );
    wallet = created.rows[0];
    if (!wallet) {
        walletRes = await client.query(
            "SELECT id, current_balance, negative_threshold, is_locked FROM wallets WHERE user_id = $1 FOR UPDATE",
            [normalizedUserId]
        );
        wallet = walletRes.rows[0];
    }
    if (!wallet) {
        throw createSettlementError(`Wallet record missing for user ${normalizedUserId}`, "WALLET_MISSING", 500);
    }
    return wallet;
}

async function applyCancellationPenalty({ userId, rideId, amount }) {
    if (!pool || !amount || amount <= 0) {
        return { charged: false, amount: 0, reason: "no_charge" };
    }

    const client = await pool.connect();
    try {
        await client.query("BEGIN");

        const wallet = await lockOrCreateWalletInTx(client, userId);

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

function createSettlementError(message, code = "SETTLEMENT_FAILED", statusCode = 500) {
    const err = new Error(message);
    err.code = code;
    err.statusCode = statusCode;
    return err;
}

async function getFinancialSettings({ throwOnError = false } = {}) {
    if (!pool) {
        if (throwOnError) {
            throw createSettlementError("PAYMENT_DATABASE_URL is not configured", "PAYMENT_DB_UNCONFIGURED", 503);
        }
        return null;
    }
    try {
        const res = await pool.query("SELECT * FROM platform_financial_settings LIMIT 1");
        const row = res.rows[0] || null;
        if (!row) return null;
        // Legacy rows may still hold a commission or hybrid value. Use the enforced model.
        return { ...row, stored_business_model: row.business_model ?? null, business_model: SUPPORTED_BUSINESS_MODEL };
    } catch (err) {
        if (!throwOnError && ["3D000", "42P01", "ECONNREFUSED"].includes(err.code)) {
            return null;
        }
        if (throwOnError && !err.statusCode) {
            err.statusCode = 503;
        }
        throw err;
    }
}

async function checkDriverSubscriptionEligibility(driverUserId, { inFlightCount = 0 } = {}) {
    const settings = await getFinancialSettings({ throwOnError: true });
    if (!settings) {
        throw createSettlementError(
            "Platform financial settings are not configured; cannot verify driver subscription eligibility",
            "FINANCIAL_SETTINGS_MISSING",
            503
        );
    }
    const reservedCount = Math.max(0, parseInt(inFlightCount, 10) || 0);
    let res;
    try {
        res = await pool.query(
            `SELECT ds.*, sp.name AS plan_name, sp.max_bookings, sp.plan_type
             FROM driver_subscriptions ds
             JOIN subscription_plans sp ON ds.plan_id = sp.id
             WHERE ds.driver_user_id = $1
               AND ds.status = 'active'
               AND ds.expires_at > CURRENT_TIMESTAMP
               AND (sp.max_bookings = -1 OR (ds.bookings_used + $2) < sp.max_bookings)
             ORDER BY ds.created_at DESC, ds.expires_at DESC
             LIMIT 1`,
            [driverUserId, reservedCount]
        );
    } catch (err) {
        if (!err.statusCode) err.statusCode = 503;
        throw err;
    }
    const rawSub = res.rows[0] || null;
    if (!rawSub) {
        return {
            required: true,
            eligible: false,
            business_model: SUPPORTED_BUSINESS_MODEL,
            subscription: null,
            bookings_remaining: 0
        };
    }

    const maxBookings = Number(rawSub.max_bookings);
    const bookingsUsed = Number(rawSub.bookings_used || 0);
    const isUnlimited = maxBookings === -1;
    const eligible = isUnlimited || (bookingsUsed + reservedCount) < maxBookings;
    const bookingsRemaining = isUnlimited ? null : Math.max(0, maxBookings - bookingsUsed - reservedCount);

    return {
        required: true,
        eligible,
        business_model: SUPPORTED_BUSINESS_MODEL,
        subscription: eligible
            ? {
                ...rawSub,
                max_bookings: maxBookings,
                bookings_used: bookingsUsed,
                bookings_remaining: bookingsRemaining,
                is_unlimited: isUnlimited
            }
            : null,
        bookings_remaining: bookingsRemaining
    };
}

async function consumeRideSubscriptionBooking({ driverUserId, rideId }) {
    if (!driverUserId || !rideId) {
        throw createSettlementError("driverUserId and rideId are required for subscription booking consumption", "INVALID_SETTLEMENT_INPUT", 400);
    }
    if (!pool) {
        throw createSettlementError("PAYMENT_DATABASE_URL is not configured; cannot update subscription usage", "PAYMENT_DB_UNCONFIGURED", 503);
    }

    const settings = await getFinancialSettings({ throwOnError: true });
    if (!settings) {
        throw createSettlementError("Platform financial settings are not configured in Payment DB", "FINANCIAL_SETTINGS_MISSING", 503);
    }

    const normalizedRideId = String(rideId).trim().toLowerCase();
    const normalizedDriverId = String(driverUserId).trim().toLowerCase();
    const client = await pool.connect();
    let subscriptionUsedIncremented = false;
    let alreadyRecorded = false;
    let subscriptionId = null;

    try {
        await client.query("BEGIN");

        await client.query(
            "SELECT pg_advisory_xact_lock(hashtext('ride_sub_consume:' || $1::text))",
            [normalizedRideId]
        );

        const existingUsageRes = await client.query(
            `SELECT subscription_id
             FROM ride_subscription_usages
             WHERE ride_id = $1
             LIMIT 1`,
            [normalizedRideId]
        );

        if (existingUsageRes.rows[0]) {
            subscriptionUsedIncremented = true;
            alreadyRecorded = true;
            subscriptionId = existingUsageRes.rows[0].subscription_id || null;
        } else {
            const activeSubRes = await client.query(
                `SELECT ds.id, ds.bookings_used, sp.max_bookings
                 FROM driver_subscriptions ds
                 JOIN subscription_plans sp ON ds.plan_id = sp.id
                 WHERE ds.driver_user_id = $1
                   AND ds.status = 'active'
                   AND ds.expires_at > CURRENT_TIMESTAMP
                   AND (sp.max_bookings = -1 OR ds.bookings_used < sp.max_bookings)
                 ORDER BY ds.created_at DESC, ds.expires_at DESC
                 LIMIT 1
                 FOR UPDATE OF ds`,
                [normalizedDriverId]
            );
            const activeSub = activeSubRes.rows[0] || null;
            const canConsumeQuota = Boolean(activeSub) && (
                Number(activeSub.max_bookings) === -1
                || Number(activeSub.bookings_used || 0) < Number(activeSub.max_bookings)
            );
            if (canConsumeQuota) {
                await client.query(
                    `INSERT INTO ride_subscription_usages (ride_id, subscription_id, driver_user_id)
                     VALUES ($1, $2, $3)`,
                    [normalizedRideId, activeSub.id, normalizedDriverId]
                );
                const subLogRes = await client.query(
                    `UPDATE driver_subscriptions ds
                     SET bookings_used = ds.bookings_used + 1
                     FROM subscription_plans sp
                     WHERE ds.id = $1
                       AND ds.plan_id = sp.id
                       AND ds.status = 'active'
                       AND ds.expires_at > CURRENT_TIMESTAMP
                       AND (sp.max_bookings = -1 OR ds.bookings_used < sp.max_bookings)
                     RETURNING ds.id`,
                    [activeSub.id]
                );
                subscriptionUsedIncremented = Boolean(subLogRes.rows[0]);
                subscriptionId = activeSub.id;
            }
        }

        await client.query("COMMIT");
        return {
            subscriptionUsedIncremented,
            alreadyRecorded,
            subscriptionId,
            settings
        };
    } catch (err) {
        await client.query("ROLLBACK").catch(() => { });
        throw err;
    } finally {
        client.release();
    }
}

async function settleCompletedRideFinancials({ driverUserId, rideId, agreedFare }) {
    if (!driverUserId || !rideId) {
        throw createSettlementError("driverUserId and rideId are required for settlement", "INVALID_SETTLEMENT_INPUT", 400);
    }
    if (!pool) {
        throw createSettlementError("PAYMENT_DATABASE_URL is not configured; cannot settle completed ride", "PAYMENT_DB_UNCONFIGURED", 503);
    }

    // Separate committed transaction ensures subscription usage cannot be rolled back by loyalty failures
    const usageResult = await consumeRideSubscriptionBooking({ driverUserId, rideId });
    const subscriptionUsedIncremented = Boolean(usageResult.subscriptionUsedIncremented);

    // Subscription-only model: no per-ride commission or fare deduction is created.
    return { commissionCharged: 0, subscriptionUsedIncremented };
}

async function awardRideLoyaltyPoints({ customerUserId, rideId }) {
    if (!customerUserId || !rideId) return { awarded: false, points: 0 };
    if (!pool) {
        throw createSettlementError("PAYMENT_DATABASE_URL is not configured; cannot award ride loyalty points", "PAYMENT_DB_UNCONFIGURED");
    }

    const settings = await getFinancialSettings({ throwOnError: true });
    if (!settings) {
        throw createSettlementError("Platform financial settings are not configured in Payment DB", "FINANCIAL_SETTINGS_MISSING");
    }
    const points = Number(settings.loyalty_points_per_ride);
    if (!Number.isInteger(points) || points <= 0) {
        return { awarded: false, points: 0 };
    }

    const normalizedRideId = String(rideId).trim().toLowerCase();
    const normalizedCustomerId = String(customerUserId).trim().toLowerCase();
    const client = await pool.connect();
    try {
        await client.query("BEGIN");

        await client.query(
            "SELECT pg_advisory_xact_lock(hashtext('loyalty_ride:' || $1::text))",
            [normalizedRideId]
        );

        const existing = await client.query(
            "SELECT id, points FROM loyalty_transactions WHERE customer_user_id = $1 AND category = 'ride_earn' AND reference_id = $2 LIMIT 1",
            [normalizedCustomerId, normalizedRideId]
        );
        if (existing.rows[0]) {
            await client.query("COMMIT");
            return { awarded: false, points: Number(existing.rows[0].points || points), duplicate: true };
        }

        await client.query(
            `INSERT INTO customer_loyalty_accounts (customer_user_id, points_balance, lifetime_points_earned)
             VALUES ($1, $2, $2)
             ON CONFLICT (customer_user_id) DO UPDATE SET
                points_balance = customer_loyalty_accounts.points_balance + $2,
                lifetime_points_earned = customer_loyalty_accounts.lifetime_points_earned + $2,
                updated_at = CURRENT_TIMESTAMP`,
            [normalizedCustomerId, points]
        );

        await client.query(
            `INSERT INTO loyalty_transactions (customer_user_id, points, category, reference_id)
             VALUES ($1, $2, 'ride_earn', $3)`,
            [normalizedCustomerId, points, normalizedRideId]
        );

        await client.query("COMMIT");
        return { awarded: true, points };
    } catch (err) {
        await client.query("ROLLBACK").catch(() => { });
        throw err;
    } finally {
        client.release();
    }
}

module.exports = {
    pool,
    getFinancialSettings,
    checkDriverSubscriptionEligibility,
    consumeRideSubscriptionBooking,
    settleCompletedRideFinancials,
    applyCancellationPenalty,
    awardRideLoyaltyPoints
};
