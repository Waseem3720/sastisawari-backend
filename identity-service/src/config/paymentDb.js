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

function formatSubscriptionRow(row) {
    if (!row) {
        return {
            status: "Inactive",
            planName: "—",
            start: null,
            end: null,
            amount: 0,
            paymentMethod: "—",
            bookingsUsed: 0
        };
    }

    const expiresAtMs = row.expires_at ? new Date(row.expires_at).getTime() : 0;
    const rawStatus = String(row.status || "").toLowerCase();
    let statusLabel = "Inactive";
    if (rawStatus === "active") {
        statusLabel = expiresAtMs > Date.now() ? "Active" : "Expired";
    } else if (rawStatus === "expired") {
        statusLabel = "Expired";
    } else if (rawStatus === "cancelled") {
        statusLabel = "Cancelled";
    }

    return {
        id: row.id,
        planId: row.plan_id,
        planName: row.plan_name || "—",
        status: statusLabel,
        start: row.starts_at || null,
        end: row.expires_at || null,
        amount: Number(row.price_paid || 0),
        paymentMethod: row.payment_method
            ? String(row.payment_method).charAt(0).toUpperCase() + String(row.payment_method).slice(1)
            : "—",
        bookingsUsed: Number(row.bookings_used || 0)
    };
}

/**
 * Loads a user's wallet balance, lifetime inflow/outflow summary, and recent ledger transactions.
 * Never throws: if Payment DB is unavailable or wallet doesn't exist yet, returns zeroed defaults.
 */
async function getUserWalletDetail(userId, { limit = 50 } = {}) {
    const empty = {
        balance: 0,
        inflow: 0,
        outflow: 0,
        creditCount: 0,
        debitCount: 0,
        totalTransactions: 0,
        transactions: []
    };
    if (!paymentPool || !userId) return empty;

    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);

    try {
        const walletRes = await query(
            "SELECT id, current_balance FROM wallets WHERE user_id = $1 LIMIT 1",
            [userId]
        );
        const wallet = walletRes.rows[0];
        if (!wallet) return empty;

        const [summaryRes, txRes] = await Promise.all([
            query(
                `SELECT
                    COALESCE(SUM(CASE WHEN txn_type = 'credit' THEN amount ELSE 0 END), 0) AS inflow,
                    COALESCE(SUM(CASE WHEN txn_type = 'debit' THEN amount ELSE 0 END), 0) AS outflow,
                    COUNT(*) FILTER (WHERE txn_type = 'credit')::int AS credit_count,
                    COUNT(*) FILTER (WHERE txn_type = 'debit')::int AS debit_count,
                    COUNT(*)::int AS total_count
                 FROM wallet_transactions
                 WHERE wallet_id = $1`,
                [wallet.id]
            ),
            query(
                `SELECT id, amount, txn_type, category, balance_before, balance_after,
                        reference_id, description, created_at
                 FROM wallet_transactions
                 WHERE wallet_id = $1
                 ORDER BY created_at DESC
                 LIMIT $2`,
                [wallet.id, safeLimit]
            )
        ]);

        const summary = summaryRes.rows[0] || {};
        return {
            balance: Number(wallet.current_balance || 0),
            inflow: Number(summary.inflow || 0),
            outflow: Number(summary.outflow || 0),
            creditCount: Number(summary.credit_count || 0),
            debitCount: Number(summary.debit_count || 0),
            totalTransactions: Number(summary.total_count || 0),
            transactions: txRes.rows.map((row) => ({
                id: row.id,
                type: row.txn_type,
                category: row.category,
                amount: Number(row.amount || 0),
                balanceBefore: Number(row.balance_before || 0),
                balanceAfter: Number(row.balance_after || 0),
                referenceId: row.reference_id || null,
                note: row.description,
                date: row.created_at
            }))
        };
    } catch (err) {
        console.error("Failed to load user wallet detail:", err.message);
        return empty;
    }
}

const getDriverWalletDetail = getUserWalletDetail;

function formatLoyaltyCategoryNote(category, referenceId = null) {
    const clean = String(category || "").trim().toLowerCase();
    if (clean === "ride_earn") {
        return referenceId ? `Ride completion reward (#${referenceId})` : "Ride completion reward";
    }
    if (clean === "wallet_conversion") return "Converted loyalty points to wallet";
    if (clean === "manual_bonus") return "Admin loyalty points bonus";
    return clean ? clean.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) : "Loyalty adjustment";
}

/**
 * Loads a customer's loyalty balance, lifetime earned/redeemed, conversion rules, and ledger transactions.
 * Never throws: if Payment DB is unavailable or account doesn't exist yet, returns zeroed defaults.
 */
async function getCustomerLoyaltyDetail(userId, { limit = 50 } = {}) {
    const empty = {
        pointsBalance: 0,
        earned: 0,
        redeemed: 0,
        earnedCount: 0,
        redeemedCount: 0,
        totalTransactions: 0,
        rules: {
            pointsPerRide: null,
            conversionRate: null,
            minRedeemable: null
        },
        transactions: []
    };
    if (!paymentPool || !userId) return empty;

    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);

    try {
        const [accRes, txRes, countsRes, settingsRes] = await Promise.all([
            query(
                `SELECT points_balance, lifetime_points_earned, lifetime_points_redeemed
                 FROM customer_loyalty_accounts
                 WHERE customer_user_id = $1
                 LIMIT 1`,
                [userId]
            ),
            query(
                `SELECT id, points, category, reference_id, created_at
                 FROM loyalty_transactions
                 WHERE customer_user_id = $1
                 ORDER BY created_at DESC
                 LIMIT $2`,
                [userId, safeLimit]
            ),
            query(
                `SELECT
                    COUNT(*) FILTER (WHERE points > 0)::int AS earned_count,
                    COUNT(*) FILTER (WHERE points < 0)::int AS redeemed_count,
                    COUNT(*)::int AS total_count
                 FROM loyalty_transactions
                 WHERE customer_user_id = $1`,
                [userId]
            ),
            query(
                `SELECT loyalty_points_per_ride, loyalty_conversion_rate, min_redeemable_points
                 FROM platform_financial_settings
                 LIMIT 1`
            )
        ]);

        const acc = accRes.rows[0];
        const counts = countsRes.rows[0] || {};
        const settings = settingsRes.rows[0] || {};

        return {
            pointsBalance: Number(acc?.points_balance || 0),
            earned: Number(acc?.lifetime_points_earned || 0),
            redeemed: Number(acc?.lifetime_points_redeemed || 0),
            earnedCount: Number(counts.earned_count || 0),
            redeemedCount: Number(counts.redeemed_count || 0),
            totalTransactions: Number(counts.total_count || 0),
            rules: {
                pointsPerRide: settings.loyalty_points_per_ride !== undefined && settings.loyalty_points_per_ride !== null
                    ? Number(settings.loyalty_points_per_ride)
                    : null,
                conversionRate: settings.loyalty_conversion_rate !== undefined && settings.loyalty_conversion_rate !== null
                    ? Number(settings.loyalty_conversion_rate)
                    : null,
                minRedeemable: settings.min_redeemable_points !== undefined && settings.min_redeemable_points !== null
                    ? Number(settings.min_redeemable_points)
                    : null
            },
            transactions: txRes.rows.map((row) => {
                const rawPts = Number(row.points || 0);
                return {
                    id: row.id,
                    type: rawPts >= 0 ? "earn" : "redeem",
                    points: Math.abs(rawPts),
                    category: row.category,
                    referenceId: row.reference_id || null,
                    note: formatLoyaltyCategoryNote(row.category, row.reference_id),
                    date: row.created_at
                };
            })
        };
    } catch (err) {
        console.error("Failed to load customer loyalty detail:", err.message);
        return empty;
    }
}

/**
 * Credits manual bonus loyalty points to a customer atomically inside Payment DB.
 */
async function addCustomerLoyaltyPointsAdmin({ userId, points }) {
    if (!paymentPool) {
        throw createPaymentError("PAYMENT_DATABASE_URL is not configured", 503);
    }
    const pts = Math.floor(Number(points));
    if (!Number.isFinite(pts) || pts <= 0) {
        throw createPaymentError("Valid positive integer points amount is required", 400);
    }

    const client = await paymentPool.connect();
    try {
        await client.query("BEGIN");
        const accRes = await client.query(
            `INSERT INTO customer_loyalty_accounts (customer_user_id, points_balance, lifetime_points_earned)
             VALUES ($1, $2, $2)
             ON CONFLICT (customer_user_id) DO UPDATE SET
                points_balance = customer_loyalty_accounts.points_balance + $2,
                lifetime_points_earned = customer_loyalty_accounts.lifetime_points_earned + $2,
                updated_at = CURRENT_TIMESTAMP
             RETURNING *`,
            [userId, pts]
        );
        await client.query(
            `INSERT INTO loyalty_transactions (customer_user_id, points, category)
             VALUES ($1, $2, 'manual_bonus')`,
            [userId, pts]
        );
        await client.query("COMMIT");
        return {
            pointsAdded: pts,
            pointsBalance: Number(accRes.rows[0]?.points_balance || 0)
        };
    } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

/**
 * Converts a customer's loyalty points into wallet balance using platform_financial_settings rules.
 */
async function convertCustomerLoyaltyPointsAdmin({ userId, points, adminId = null }) {
    if (!paymentPool) {
        throw createPaymentError("PAYMENT_DATABASE_URL is not configured", 503);
    }
    const pointsToRedeem = Math.floor(Number(points));
    if (!Number.isFinite(pointsToRedeem) || pointsToRedeem <= 0) {
        throw createPaymentError("Valid positive integer points amount is required", 400);
    }

    const client = await paymentPool.connect();
    try {
        await client.query("BEGIN");

        const settingsRes = await client.query(
            `SELECT loyalty_conversion_rate, min_redeemable_points
             FROM platform_financial_settings
             LIMIT 1 FOR SHARE`
        );
        const settings = settingsRes.rows[0];
        const rate = Number(settings?.loyalty_conversion_rate);
        const minRedeemable = Number(settings?.min_redeemable_points);
        if (!Number.isFinite(rate) || rate <= 0 || !Number.isFinite(minRedeemable) || minRedeemable <= 0) {
            throw createPaymentError("Loyalty settings are not configured in Payment settings", 503);
        }
        if (pointsToRedeem < minRedeemable) {
            throw createPaymentError(`Minimum redeemable loyalty points is ${minRedeemable} points`, 400);
        }

        const walletCreditAmount = Math.floor(pointsToRedeem / rate);
        if (walletCreditAmount <= 0) {
            throw createPaymentError(`At least ${rate} points are required to redeem Rs 1`, 400);
        }

        const accRes = await client.query(
            "SELECT * FROM customer_loyalty_accounts WHERE customer_user_id = $1 FOR UPDATE",
            [userId]
        );
        const acc = accRes.rows[0];
        if (!acc || Number(acc.points_balance || 0) < pointsToRedeem) {
            throw createPaymentError("Insufficient loyalty points balance", 400);
        }

        const updatedAccRes = await client.query(
            `UPDATE customer_loyalty_accounts
             SET points_balance = points_balance - $2,
                 lifetime_points_redeemed = lifetime_points_redeemed + $2,
                 updated_at = CURRENT_TIMESTAMP
             WHERE customer_user_id = $1
             RETURNING *`,
            [userId, pointsToRedeem]
        );
        await client.query(
            `INSERT INTO loyalty_transactions (customer_user_id, points, category)
             VALUES ($1, $2, 'wallet_conversion')`,
            [userId, -pointsToRedeem]
        );

        const wallet = await createOrLockWalletInPaymentTx({
            paymentClient: client,
            userId,
            isDriverVerified: false
        });
        const balanceBefore = Number(wallet.current_balance || 0);
        const balanceAfter = Number((balanceBefore + walletCreditAmount).toFixed(2));
        await client.query(
            "UPDATE wallets SET current_balance = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
            [wallet.id, balanceAfter]
        );
        await client.query(
            `INSERT INTO wallet_transactions (wallet_id, amount, txn_type, category, balance_before, balance_after, description, authorized_by_admin_id)
             VALUES ($1, $2, 'credit', 'loyalty_conversion', $3, $4, $5, $6)`,
            [wallet.id, walletCreditAmount, balanceBefore, balanceAfter, `Converted ${pointsToRedeem} loyalty points into Rs ${walletCreditAmount}`, adminId]
        );

        await client.query("COMMIT");
        return {
            pointsConverted: pointsToRedeem,
            walletCreditAmount,
            remainingPoints: Number(updatedAccRes.rows[0]?.points_balance || 0),
            newWalletBalance: balanceAfter
        };
    } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

function formatPayoutMethodLabel(method, bankName) {
    const clean = String(method || "").trim().toLowerCase();
    if (clean === "jazzcash") return "JazzCash";
    if (clean === "easypaisa") return "EasyPaisa";
    if (clean === "bank_transfer") return bankName ? `Bank Transfer (${bankName})` : "Bank Transfer";
    return clean ? clean.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) : "—";
}

function formatPayoutStatusLabel(status) {
    const clean = String(status || "").trim().toLowerCase();
    if (!clean) return "Pending";
    return clean.charAt(0).toUpperCase() + clean.slice(1);
}

/**
 * Loads a driver's lifetime payout summary and recent withdrawal requests from Payment DB.
 * Never throws: if Payment DB is unavailable, returns zeroed defaults.
 */
async function getDriverWithdrawalsDetail(userId, { limit = 50 } = {}) {
    const empty = {
        totalAmount: 0,
        approvedAmount: 0,
        pendingAmount: 0,
        rejectedAmount: 0,
        totalCount: 0,
        approvedCount: 0,
        pendingCount: 0,
        rejectedCount: 0,
        withdrawals: []
    };
    if (!paymentPool || !userId) return empty;

    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);

    try {
        const [summaryRes, rowsRes] = await Promise.all([
            query(
                `SELECT
                    COALESCE(SUM(amount), 0) AS total_amount,
                    COALESCE(SUM(CASE WHEN status = 'approved' THEN amount ELSE 0 END), 0) AS approved_amount,
                    COALESCE(SUM(CASE WHEN status = 'pending' THEN amount ELSE 0 END), 0) AS pending_amount,
                    COALESCE(SUM(CASE WHEN status = 'rejected' THEN amount ELSE 0 END), 0) AS rejected_amount,
                    COUNT(*)::int AS total_count,
                    COUNT(*) FILTER (WHERE status = 'approved')::int AS approved_count,
                    COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_count,
                    COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected_count
                 FROM payout_requests
                 WHERE driver_user_id = $1`,
                [userId]
            ),
            query(
                `SELECT id, amount, payout_method, bank_name, account_title,
                        account_number_iban, status, rejection_reason,
                        processed_at, created_at
                 FROM payout_requests
                 WHERE driver_user_id = $1
                 ORDER BY created_at DESC
                 LIMIT $2`,
                [userId, safeLimit]
            )
        ]);

        const summary = summaryRes.rows[0] || {};
        return {
            totalAmount: Number(summary.total_amount || 0),
            approvedAmount: Number(summary.approved_amount || 0),
            pendingAmount: Number(summary.pending_amount || 0),
            rejectedAmount: Number(summary.rejected_amount || 0),
            totalCount: Number(summary.total_count || 0),
            approvedCount: Number(summary.approved_count || 0),
            pendingCount: Number(summary.pending_count || 0),
            rejectedCount: Number(summary.rejected_count || 0),
            withdrawals: rowsRes.rows.map((row) => ({
                id: row.id,
                method: formatPayoutMethodLabel(row.payout_method, row.bank_name),
                payoutMethod: row.payout_method,
                bankName: row.bank_name || null,
                accountTitle: row.account_title,
                accountNumberIban: row.account_number_iban,
                amount: Number(row.amount || 0),
                status: formatPayoutStatusLabel(row.status),
                rejectionReason: row.rejection_reason || null,
                processedAt: row.processed_at || null,
                date: row.created_at
            }))
        };
    } catch (err) {
        console.error("Failed to load driver withdrawals detail:", err.message);
        return empty;
    }
}

/**
 * Loads the driver's saved bank account (driver_bank_accounts), falling back to the
 * latest payout_requests record when no dedicated bank profile has been saved yet.
 * Never throws: if Payment DB or table is unavailable, returns null.
 */
async function getDriverBankDetail(userId) {
    if (!paymentPool || !userId) return null;

    try {
        const bankRes = await query(
            `SELECT id, bank_name, account_title, account_number, iban, branch,
                    is_verified, verified_at, updated_at
             FROM driver_bank_accounts
             WHERE driver_user_id = $1
             LIMIT 1`,
            [userId]
        );
        const saved = bankRes.rows[0];
        if (saved) {
            return {
                id: saved.id,
                bankName: saved.bank_name || null,
                accountTitle: saved.account_title || null,
                accountNumber: saved.account_number || null,
                iban: saved.iban || null,
                branch: saved.branch || null,
                verified: Boolean(saved.is_verified),
                verifiedAt: saved.verified_at || null,
                updatedAt: saved.updated_at || null,
                source: "bank_account"
            };
        }
    } catch (err) {
        if (err && err.code !== "42P01") {
            console.error("Failed to load driver bank account:", err.message);
        }
    }

    try {
        const payoutRes = await query(
            `SELECT id, payout_method, bank_name, account_title, account_number_iban, status, created_at
             FROM payout_requests
             WHERE driver_user_id = $1
             ORDER BY (payout_method = 'bank_transfer') DESC, created_at DESC
             LIMIT 1`,
            [userId]
        );
        const payout = payoutRes.rows[0];
        if (!payout) return null;

        const inferredBank = payout.bank_name
            || (payout.payout_method === "jazzcash"
                ? "JazzCash"
                : payout.payout_method === "easypaisa"
                    ? "EasyPaisa"
                    : null);
        const rawAcct = String(payout.account_number_iban || "").trim();
        const looksLikeIban = /^PK/i.test(rawAcct);

        return {
            id: payout.id,
            bankName: inferredBank,
            accountTitle: payout.account_title || null,
            accountNumber: looksLikeIban ? null : (rawAcct || null),
            iban: looksLikeIban ? rawAcct : null,
            branch: null,
            verified: payout.status === "approved",
            verifiedAt: null,
            updatedAt: payout.created_at || null,
            source: "payout_request"
        };
    } catch (err) {
        console.error("Failed to load driver bank fallback from payouts:", err.message);
        return null;
    }
}

/**
 * Marks a saved driver bank account as verified or unverified in Payment DB.
 */
async function verifyDriverBankAccount({ userId, verified, adminId = null }) {
    if (!paymentPool) {
        throw createPaymentError("PAYMENT_DATABASE_URL is not configured", 503);
    }
    const isVerified = Boolean(verified);
    const res = await query(
        `UPDATE driver_bank_accounts
         SET is_verified = $2,
             verified_by_admin_id = CASE WHEN $2 THEN $3::uuid ELSE NULL END,
             verified_at = CASE WHEN $2 THEN CURRENT_TIMESTAMP ELSE NULL END,
             updated_at = CURRENT_TIMESTAMP
         WHERE driver_user_id = $1
         RETURNING id, bank_name, account_title, account_number, iban, branch,
                   is_verified, verified_at, updated_at`,
        [userId, isVerified, adminId]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
        id: row.id,
        bankName: row.bank_name || null,
        accountTitle: row.account_title || null,
        accountNumber: row.account_number || null,
        iban: row.iban || null,
        branch: row.branch || null,
        verified: Boolean(row.is_verified),
        verifiedAt: row.verified_at || null,
        updatedAt: row.updated_at || null,
        source: "bank_account"
    };
}

function formatMlmStatusLabel(status) {
    const clean = String(status || "").trim().toLowerCase();
    if (clean === "qualified") return "Qualified";
    if (clean === "withheld_inactive_rides") return "Withheld (Inactive Rides)";
    if (clean === "withheld_negative_balance") return "Withheld (Negative Balance)";
    if (clean === "withheld_locked_wallet") return "Withheld (Locked Wallet)";
    return clean ? clean.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) : "Unknown";
}

/**
 * Loads a driver's real 20-level MLM incentive summary, level breakdown, and recent
 * distribution events from Payment DB (`mlm_fee_distributions`), enriched with
 * source driver names from Identity DB. Never throws.
 */
async function getDriverIncentivesDetail(userId, { limit = 50 } = {}) {
    const empty = {
        totalEarned: 0,
        qualifiedCount: 0,
        withheldCount: 0,
        totalDistributions: 0,
        byLevel: [],
        distributions: []
    };
    if (!paymentPool || !userId) return empty;

    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);

    try {
        const [summaryRes, levelRes, rowsRes] = await Promise.all([
            query(
                `SELECT
                    COALESCE(SUM(CASE WHEN qualification_status = 'qualified' THEN distributed_amount ELSE 0 END), 0) AS total_earned,
                    COUNT(*) FILTER (WHERE qualification_status = 'qualified')::int AS qualified_count,
                    COUNT(*) FILTER (WHERE qualification_status <> 'qualified')::int AS withheld_count,
                    COUNT(*)::int AS total_count
                 FROM mlm_fee_distributions
                 WHERE beneficiary_user_id = $1`,
                [userId]
            ),
            query(
                `SELECT depth_level,
                        COUNT(*)::int AS count,
                        COUNT(*) FILTER (WHERE qualification_status = 'qualified')::int AS qualified_count,
                        COALESCE(SUM(CASE WHEN qualification_status = 'qualified' THEN distributed_amount ELSE 0 END), 0) AS total_amount
                 FROM mlm_fee_distributions
                 WHERE beneficiary_user_id = $1
                 GROUP BY depth_level
                 ORDER BY depth_level ASC`,
                [userId]
            ),
            query(
                `SELECT id, subscription_id, source_driver_user_id, depth_level,
                        distributed_amount, qualification_status, created_at
                 FROM mlm_fee_distributions
                 WHERE beneficiary_user_id = $1
                 ORDER BY created_at DESC
                 LIMIT $2`,
                [userId, safeLimit]
            )
        ]);

        const sourceIds = [
            ...new Set(rowsRes.rows.map((r) => r.source_driver_user_id).filter(Boolean).map(String))
        ];
        const sourceUsersById = {};
        if (sourceIds.length > 0) {
            try {
                const uRes = await db.query(
                    "SELECT id, full_name, phone_number FROM users WHERE id::text = ANY($1::text[])",
                    [sourceIds]
                );
                for (const u of uRes.rows) {
                    sourceUsersById[String(u.id).toLowerCase()] = u;
                }
            } catch {
                // Degrade gracefully without source driver names
            }
        }

        const summary = summaryRes.rows[0] || {};
        return {
            totalEarned: Number(summary.total_earned || 0),
            qualifiedCount: Number(summary.qualified_count || 0),
            withheldCount: Number(summary.withheld_count || 0),
            totalDistributions: Number(summary.total_count || 0),
            byLevel: levelRes.rows.map((row) => ({
                depthLevel: Number(row.depth_level),
                count: Number(row.count || 0),
                qualifiedCount: Number(row.qualified_count || 0),
                totalAmount: Number(row.total_amount || 0)
            })),
            distributions: rowsRes.rows.map((row) => {
                const srcKey = String(row.source_driver_user_id || "").toLowerCase();
                const srcUser = sourceUsersById[srcKey] || null;
                return {
                    id: row.id,
                    subscriptionId: row.subscription_id,
                    sourceDriverUserId: row.source_driver_user_id,
                    sourceDriverName: srcUser?.full_name || srcUser?.phone_number || "Captain",
                    sourceDriverPhone: srcUser?.phone_number || null,
                    depthLevel: Number(row.depth_level),
                    amount: Number(row.distributed_amount || 0),
                    qualificationStatus: row.qualification_status,
                    statusLabel: formatMlmStatusLabel(row.qualification_status),
                    date: row.created_at
                };
            })
        };
    } catch (err) {
        console.error("Failed to load driver MLM incentives detail:", err.message);
        return empty;
    }
}

/**
 * Batch driver subscription lookup for admin list endpoints.
 * Picks the currently active subscription first, or the latest historical subscription.
 * Never throws: if Payment DB is unavailable, callers fall back cleanly.
 */
async function getDriverSubscriptionsByUserIds(userIds = []) {
    if (!paymentPool) return {};

    const ids = [...new Set((userIds || []).filter(Boolean).map((id) => String(id)))];
    if (ids.length === 0) return {};

    try {
        const res = await query(
            `SELECT DISTINCT ON (ds.driver_user_id)
                    ds.id,
                    ds.driver_user_id,
                    ds.plan_id,
                    sp.name AS plan_name,
                    ds.payment_method,
                    ds.price_paid,
                    ds.bookings_used,
                    ds.starts_at,
                    ds.expires_at,
                    ds.status,
                    ds.created_at
             FROM driver_subscriptions ds
             JOIN subscription_plans sp ON ds.plan_id = sp.id
             WHERE ds.driver_user_id::text = ANY($1::text[])
             ORDER BY ds.driver_user_id,
                      (ds.status = 'active' AND ds.expires_at > CURRENT_TIMESTAMP) DESC,
                      ds.expires_at DESC,
                      ds.created_at DESC`,
            [ids]
        );
        return res.rows.reduce((map, row) => {
            map[String(row.driver_user_id)] = formatSubscriptionRow(row);
            return map;
        }, {});
    } catch (err) {
        console.error("Failed to load driver subscriptions for admin list:", err.message);
        return {};
    }
}

/**
 * Loads the driver's latest subscription summary and recent subscription history.
 */
async function getDriverSubscriptionDetail(userId) {
    if (!paymentPool || !userId) {
        return { current: formatSubscriptionRow(null), history: [] };
    }

    try {
        const res = await query(
            `SELECT ds.id,
                    ds.driver_user_id,
                    ds.plan_id,
                    sp.name AS plan_name,
                    ds.payment_method,
                    ds.price_paid,
                    ds.bookings_used,
                    ds.starts_at,
                    ds.expires_at,
                    ds.status,
                    ds.created_at
             FROM driver_subscriptions ds
             JOIN subscription_plans sp ON ds.plan_id = sp.id
             WHERE ds.driver_user_id = $1
             ORDER BY (ds.status = 'active' AND ds.expires_at > CURRENT_TIMESTAMP) DESC,
                      ds.expires_at DESC,
                      ds.created_at DESC
             LIMIT 20`,
            [userId]
        );
        const history = res.rows.map(formatSubscriptionRow);
        return {
            current: history[0] || formatSubscriptionRow(null),
            history
        };
    } catch (err) {
        console.error("Failed to load driver subscription detail:", err.message);
        return { current: formatSubscriptionRow(null), history: [] };
    }
}

/**
 * Credits a user's wallet for Admin dashboard top-ups using authoritative verification status
 * and centrally configured negative_threshold on wallet initialization.
 */
async function creditUserWalletAdmin({ userId, amount, description, adminId = null }) {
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
            [wallet.id, creditAmount, balanceBefore, balanceAfter, description, adminId]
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
    getUserWalletDetail,
    getDriverWalletDetail,
    getCustomerLoyaltyDetail,
    addCustomerLoyaltyPointsAdmin,
    convertCustomerLoyaltyPointsAdmin,
    getDriverWithdrawalsDetail,
    getDriverBankDetail,
    verifyDriverBankAccount,
    getDriverIncentivesDetail,
    getLoyaltyPointsByUserIds,
    getDriverSubscriptionsByUserIds,
    getDriverSubscriptionDetail
};
