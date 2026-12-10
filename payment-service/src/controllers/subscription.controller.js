const db = require("../config/db");
const identityDb = require("../config/identityDb");
const rideDb = require("../config/rideDb");
const SubscriptionModel = require("../models/subscription.model");
const WalletModel = require("../models/wallet.model");
const SettingsModel = require("../models/settings.model");
const { success, error } = require("../utils/response");

function evaluateSubscriptionFeeQualification({ plan, dailyFee = 0, referenceDurationHours = 0 }) {
    const refFee = Number(dailyFee || 0);
    const refHours = Number(referenceDurationHours || 0);
    const pricePaid = Number(plan?.price_pkr);
    const planType = String(plan?.plan_type || "paid").trim().toLowerCase();

    const durationHoursRaw = Number(plan?.duration_hours);
    const durationDaysRaw = Number(plan?.duration_days);
    const actualPlanDurationInHours = Number.isFinite(durationHoursRaw) && durationHoursRaw > 0
        ? durationHoursRaw
        : (Number.isFinite(durationDaysRaw) && durationDaysRaw > 0 ? durationDaysRaw * 24 : 0);

    const baseMeta = {
        actual_equivalent_fee: null,
        reference_fee: Number.isFinite(refFee) && refFee > 0 ? Number(refFee.toFixed(2)) : 0,
        reference_duration_hours: Number.isFinite(refHours) && refHours > 0 ? refHours : 0,
        actual_plan_duration_hours: actualPlanDurationInHours
    };

    if (planType === "free") {
        return { qualified: false, reason: "free_plan_not_eligible", ...baseMeta };
    }
    if (!Number.isFinite(pricePaid) || pricePaid <= 0) {
        return { qualified: false, reason: "zero_or_invalid_plan_price", ...baseMeta };
    }
    if (!Number.isFinite(actualPlanDurationInHours) || actualPlanDurationInHours <= 0) {
        return { qualified: false, reason: "invalid_plan_duration", ...baseMeta };
    }

    // Fee threshold disabled when dailyFee <= 0; preserve existing MLM behavior for paid plans
    if (!Number.isFinite(refFee) || refFee <= 0) {
        return { qualified: true, reason: null, ...baseMeta };
    }

    if (!Number.isFinite(refHours) || refHours <= 0) {
        return { qualified: false, reason: "invalid_reference_duration", ...baseMeta };
    }

    const actualEquivalentFee = Number(((pricePaid * refHours) / actualPlanDurationInHours).toFixed(2));
    // Compare in integer paisa via cross-multiplication to avoid floating-point division drift
    const pricePaisa = Math.round(pricePaid * 100);
    const refFeePaisa = Math.round(refFee * 100);
    const qualified = (pricePaisa * refHours) >= (refFeePaisa * actualPlanDurationInHours);

    return {
        qualified,
        reason: qualified ? null : "below_min_equivalent_fee",
        ...baseMeta,
        actual_equivalent_fee: actualEquivalentFee
    };
}

function isWalletEligibleForMlm(walletBalance, negativeThreshold) {
    const balance = Number(walletBalance);
    const threshold = Number(negativeThreshold);
    if (!Number.isFinite(balance) || !Number.isFinite(threshold) || threshold < 0) {
        return false;
    }
    // Inclusive comparison in integer paisa avoids floating-point drift at exact boundaries
    const balancePaisa = Math.round(balance * 100);
    const minAllowedPaisa = -Math.round(threshold * 100);
    return balancePaisa >= minAllowedPaisa;
}

function resolveMlmNegativeThresholdFromContext(context) {
    if (context?.negativeThresholdValid === false) {
        return { valid: false, value: null };
    }
    const raw = context?.negativeThreshold;
    if (raw === undefined) {
        return { valid: true, value: 0 };
    }
    if (raw === null || typeof raw === "boolean" || typeof raw === "object") {
        return { valid: false, value: null };
    }
    if (typeof raw === "string" && raw.trim() === "") {
        return { valid: false, value: null };
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) {
        return { valid: false, value: null };
    }
    return { valid: true, value: parsed };
}

async function preloadMlmContextAndRides({ driverUserId, plan }) {
    const finSettings = await SettingsModel.getFinancialSettings();
    const businessModel = finSettings?.business_model || "subscription_only";
    if (businessModel === "commission") {
        return {
            earlyResult: {
                distributed: 0,
                passenger_bonus: 0,
                mlm_fee_qualified: false,
                mlm_skipped: true,
                mlm_skip_reason: "commission_business_model",
                actual_equivalent_fee: null,
                reference_fee_pkr: null,
                reference_duration_hours: null
            }
        };
    }

    const context = await identityDb.getIncentiveDistributionContext(driverUserId);
    if (!context || !context.enabled || !context.levels.length) {
        return {
            earlyResult: {
                distributed: 0,
                passenger_bonus: 0,
                mlm_fee_qualified: false,
                mlm_skipped: true,
                mlm_skip_reason: !context || !context.enabled ? "mlm_disabled" : "no_incentive_levels",
                actual_equivalent_fee: null,
                reference_fee_pkr: context?.dailyFee ?? null,
                reference_duration_hours: context?.referenceDurationHours ?? null
            }
        };
    }

    const feeCheck = evaluateSubscriptionFeeQualification({
        plan,
        dailyFee: context.dailyFee,
        referenceDurationHours: context.referenceDurationHours
    });
    if (!feeCheck.qualified) {
        return {
            earlyResult: {
                distributed: 0,
                passenger_bonus: 0,
                mlm_fee_qualified: false,
                mlm_skipped: true,
                mlm_skip_reason: feeCheck.reason,
                actual_equivalent_fee: feeCheck.actual_equivalent_fee,
                reference_fee_pkr: feeCheck.reference_fee,
                reference_duration_hours: feeCheck.reference_duration_hours,
                negative_threshold_pkr: null
            },
            context,
            feeCheck
        };
    }

    const negThresholdCheck = resolveMlmNegativeThresholdFromContext(context);
    if (!negThresholdCheck.valid) {
        return {
            earlyResult: {
                distributed: 0,
                passenger_bonus: 0,
                mlm_fee_qualified: true,
                mlm_skipped: true,
                mlm_skip_reason: "invalid_negative_threshold",
                actual_equivalent_fee: feeCheck.actual_equivalent_fee,
                reference_fee_pkr: feeCheck.reference_fee,
                reference_duration_hours: feeCheck.reference_duration_hours,
                negative_threshold_pkr: null
            },
            context,
            feeCheck
        };
    }
    const negativeThreshold = negThresholdCheck.value;

    const levelAmountByDepth = new Map();
    let totalLevelSum = 0;
    for (const lvl of context.levels) {
        const depth = parseInt(lvl.level, 10);
        const amount = Number(lvl.incentive);
        if (Number.isInteger(depth) && depth >= 1 && depth <= context.maxLevels && Number.isFinite(amount) && amount > 0) {
            levelAmountByDepth.set(depth, amount);
            totalLevelSum += amount;
        }
    }

    const minWeeklyRides = Number(context.minWeeklyRides || 0);
    const minRideDistance = Number(context.minRideDistance || 0);
    const weeklyRideCounts = minWeeklyRides > 0 && context.uplines.length > 0
        ? await rideDb.getWeeklyQualifyingRideCounts(
            context.uplines.map((u) => u.ancestor_driver_id),
            { minRideDistanceKm: minRideDistance }
        )
        : new Map();

    return {
        earlyResult: null,
        context,
        feeCheck,
        negativeThreshold,
        levelAmountByDepth,
        totalLevelSum,
        minWeeklyRides,
        weeklyRideCounts
    };
}

async function collectMlmCandidateRecipients({
    driverUserId,
    context,
    levelAmountByDepth,
    totalLevelSum,
    minWeeklyRides,
    weeklyRideCounts,
    client
}) {
    let shouldCheckPassengerReferrer = false;
    if (context.referrer && context.referrer.primary_role === "passenger" && totalLevelSum > 0) {
        const paidBefore = await client.query(
            `SELECT 1 FROM wallet_transactions
             WHERE category = 'passenger_referral_reward' AND reference_id = $1
             LIMIT 1`,
            [String(driverUserId)]
        );
        if (!paidBefore.rows[0]) {
            shouldCheckPassengerReferrer = true;
        }
    }

    const candidateMap = new Map();
    for (const upline of context.uplines) {
        const amount = levelAmountByDepth.get(Number(upline.depth));
        if (!amount || amount <= 0) continue;

        const uplineId = String(upline.ancestor_driver_id || "").trim().toLowerCase();
        const qualifyingRides = weeklyRideCounts.get(uplineId) || 0;
        const isRideQualified = minWeeklyRides <= 0 || qualifyingRides >= minWeeklyRides;
        if (isRideQualified && uplineId && !candidateMap.has(uplineId)) {
            candidateMap.set(uplineId, upline.ancestor_driver_id);
        }
    }
    if (shouldCheckPassengerReferrer && context.referrer?.id) {
        const refId = String(context.referrer.id).trim().toLowerCase();
        if (refId && !candidateMap.has(refId)) {
            candidateMap.set(refId, context.referrer.id);
        }
    }

    return { candidateMap, shouldCheckPassengerReferrer };
}

async function acquireUnifiedWalletLocksInOrder({
    userIds,
    client,
    prelockedThresholds = null,
    existingLockedWallets = null
}) {
    const lockedWallets = existingLockedWallets instanceof Map ? existingLockedWallets : new Map();
    const pendingMap = new Map();

    for (const uid of userIds) {
        const key = String(uid || "").trim().toLowerCase();
        if (key && !lockedWallets.has(key) && !pendingMap.has(key)) {
            pendingMap.set(key, uid);
        }
    }

    let thresholds = prelockedThresholds;
    if (pendingMap.size > 0) {
        // Global lock order: acquire platform_financial_settings FOR SHARE once before locking any wallets
        thresholds = thresholds || await SettingsModel.getWalletNegativeThresholds(client, { forShare: true });
        // Match PostgreSQL UUID ORDER BY w.user_id ASC byte/ASCII ordering deterministically across locales
        const sortedKeys = Array.from(pendingMap.keys()).sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
        for (const key of sortedKeys) {
            const lockedWallet = await WalletModel.lockOrCreateWalletInTx(pendingMap.get(key), client, {
                prelockedThresholds: thresholds
            });
            lockedWallets.set(key, lockedWallet);
        }
    }

    return { thresholds, lockedWallets };
}

async function distributeSubscriptionIncentives({
    driverUserId,
    subscriptionId,
    plan,
    client,
    preloadedMlm = null,
    preloadedCandidates = null,
    prelockedThresholds = null,
    prelockedWallets = null
}) {
    const mlmState = preloadedMlm || await preloadMlmContextAndRides({ driverUserId, plan });
    if (mlmState.earlyResult) {
        return mlmState.earlyResult;
    }

    const {
        context,
        feeCheck,
        negativeThreshold,
        levelAmountByDepth,
        totalLevelSum,
        minWeeklyRides,
        weeklyRideCounts
    } = mlmState;

    const existingMlm = await client.query(
        "SELECT 1 FROM mlm_fee_distributions WHERE subscription_id = $1 LIMIT 1",
        [subscriptionId]
    );
    if (existingMlm.rows[0]) {
        return {
            distributed: 0,
            passenger_bonus: 0,
            duplicate: true,
            mlm_fee_qualified: true,
            mlm_skipped: true,
            mlm_skip_reason: "duplicate_subscription_mlm",
            actual_equivalent_fee: feeCheck.actual_equivalent_fee,
            reference_fee_pkr: feeCheck.reference_fee,
            reference_duration_hours: feeCheck.reference_duration_hours,
            negative_threshold_pkr: negativeThreshold
        };
    }

    const { candidateMap, shouldCheckPassengerReferrer } = preloadedCandidates || await collectMlmCandidateRecipients({
        driverUserId,
        context,
        levelAmountByDepth,
        totalLevelSum,
        minWeeklyRides,
        weeklyRideCounts,
        client
    });

    // Lock buyer and all candidate recipient wallets together in one unified ascending user_id order
    const lockUserIds = [driverUserId, ...candidateMap.values()];
    const { thresholds, lockedWallets } = await acquireUnifiedWalletLocksInOrder({
        userIds: lockUserIds,
        client,
        prelockedThresholds,
        existingLockedWallets: prelockedWallets
    });

    const buyerKey = String(driverUserId || "").trim().toLowerCase();
    const buyerWallet = lockedWallets.get(buyerKey);
    const buyerBalance = Number(buyerWallet?.current_balance ?? 0);
    if (!isWalletEligibleForMlm(buyerBalance, negativeThreshold)) {
        return {
            distributed: 0,
            passenger_bonus: 0,
            mlm_fee_qualified: true,
            mlm_skipped: true,
            mlm_skip_reason: "buyer_negative_wallet_balance",
            actual_equivalent_fee: feeCheck.actual_equivalent_fee,
            reference_fee_pkr: feeCheck.reference_fee,
            reference_duration_hours: feeCheck.reference_duration_hours,
            negative_threshold_pkr: negativeThreshold
        };
    }

    let distributed = 0;
    for (const upline of context.uplines) {
        const amount = levelAmountByDepth.get(Number(upline.depth));
        if (!amount || amount <= 0) continue;

        const uplineId = String(upline.ancestor_driver_id || "").trim().toLowerCase();
        const qualifyingRides = weeklyRideCounts.get(uplineId) || 0;
        const isRideQualified = minWeeklyRides <= 0 || qualifyingRides >= minWeeklyRides;

        if (!isRideQualified) {
            await client.query(
                `INSERT INTO mlm_fee_distributions (
                    subscription_id, source_driver_user_id, beneficiary_user_id, depth_level, distributed_amount, qualification_status
                 ) VALUES ($1, $2, $3, $4, 0, 'withheld_inactive_rides')`,
                [subscriptionId, driverUserId, upline.ancestor_driver_id, upline.depth]
            );
            continue;
        }

        const uplineWallet = lockedWallets.get(uplineId);
        const uplineBalance = Number(uplineWallet?.current_balance ?? 0);
        if (!isWalletEligibleForMlm(uplineBalance, negativeThreshold)) {
            await client.query(
                `INSERT INTO mlm_fee_distributions (
                    subscription_id, source_driver_user_id, beneficiary_user_id, depth_level, distributed_amount, qualification_status
                 ) VALUES ($1, $2, $3, $4, 0, 'withheld_negative_balance')`,
                [subscriptionId, driverUserId, upline.ancestor_driver_id, upline.depth]
            );
            continue;
        }

        if (uplineWallet?.is_locked) {
            await client.query(
                `INSERT INTO mlm_fee_distributions (
                    subscription_id, source_driver_user_id, beneficiary_user_id, depth_level, distributed_amount, qualification_status
                 ) VALUES ($1, $2, $3, $4, 0, 'withheld_locked_wallet')`,
                [subscriptionId, driverUserId, upline.ancestor_driver_id, upline.depth]
            );
            continue;
        }

        const creditResult = await WalletModel.modifyBalance({
            userId: upline.ancestor_driver_id,
            user_type: "driver",
            amount,
            txn_type: "credit",
            category: "mlm_referral_credit",
            reference_id: String(subscriptionId),
            description: `Level ${upline.depth} MLM referral credit from driver subscription`,
            client,
            prelockedThresholds: thresholds,
            prelockedWallet: uplineWallet
        });
        if (uplineWallet) {
            uplineWallet.current_balance = creditResult.balance_after;
        }
        await client.query(
            `INSERT INTO mlm_fee_distributions (
                subscription_id, source_driver_user_id, beneficiary_user_id, depth_level, distributed_amount, qualification_status
             ) VALUES ($1, $2, $3, $4, $5, 'qualified')`,
            [subscriptionId, driverUserId, upline.ancestor_driver_id, upline.depth, amount]
        );
        distributed += amount;
    }

    let passengerBonus = 0;
    if (shouldCheckPassengerReferrer) {
        const refId = String(context.referrer.id || "").trim().toLowerCase();
        const refWallet = lockedWallets.get(refId);
        const refBalance = Number(refWallet?.current_balance ?? 0);
        if (isWalletEligibleForMlm(refBalance, negativeThreshold) && !refWallet?.is_locked) {
            const bonusResult = await WalletModel.modifyBalance({
                userId: context.referrer.id,
                user_type: "passenger",
                amount: totalLevelSum,
                txn_type: "credit",
                category: "passenger_referral_reward",
                reference_id: String(driverUserId),
                description: `One-time referral bonus on referred driver's first subscription`,
                client,
                prelockedThresholds: thresholds,
                prelockedWallet: refWallet
            });
            if (refWallet) {
                refWallet.current_balance = bonusResult.balance_after;
            }
            passengerBonus = totalLevelSum;
        }
    }

    return {
        distributed,
        passenger_bonus: passengerBonus,
        mlm_fee_qualified: true,
        mlm_skipped: false,
        mlm_skip_reason: null,
        actual_equivalent_fee: feeCheck.actual_equivalent_fee,
        reference_fee_pkr: feeCheck.reference_fee,
        reference_duration_hours: feeCheck.reference_duration_hours,
        negative_threshold_pkr: negativeThreshold
    };
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function createHttpError(message, statusCode = 400) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

function resolvePurchasePlanPaymentTerms(plan) {
    const price = Number(plan?.price_pkr);
    const planType = String(plan?.plan_type || "paid").trim().toLowerCase();

    if (!Number.isFinite(price) || price < 0) {
        throw createHttpError("Subscription plan has an invalid negative price", 400);
    }

    const durationHours = plan?.duration_hours != null ? Number(plan.duration_hours) : 0;
    const durationDays = plan?.duration_days != null ? Number(plan.duration_days) : 0;
    if (!(Number.isInteger(durationHours) && durationHours > 0) && !(Number.isInteger(durationDays) && durationDays > 0)) {
        throw createHttpError("Subscription plan has an invalid duration configuration", 400);
    }

    if (planType === "free") {
        if (price !== 0) {
            throw createHttpError("Free subscription plan must have price_pkr equal to 0", 400);
        }
        return { shouldDebitWallet: false, paymentMethod: "free", pricePaid: 0, planType };
    }

    if (planType === "promotional") {
        if (price === 0) {
            return { shouldDebitWallet: false, paymentMethod: "promotional", pricePaid: 0, planType };
        }
        return { shouldDebitWallet: true, paymentMethod: "wallet", pricePaid: Number(price.toFixed(2)), planType };
    }

    if (price <= 0) {
        throw createHttpError("Paid subscription plan requires price_pkr greater than 0", 400);
    }
    return { shouldDebitWallet: true, paymentMethod: "wallet", pricePaid: Number(price.toFixed(2)), planType };
}

const SubscriptionController = {
    // GET /api/v1/subscriptions/plans (List active packages for drivers)
    async getPlans(req, res) {
        try {
            const plans = await SubscriptionModel.getActivePlans();
            return success(res, "Subscription packages retrieved", plans);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/subscriptions/purchase (Driver purchases pass using wallet or activates free/promo pass)
    async purchaseSubscription(req, res) {
        const { plan_id } = req.body || {};
        if (!plan_id || !UUID_REGEX.test(String(plan_id).trim())) {
            return error(res, "Valid plan_id UUID is required", 400);
        }

        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            // Serialize all concurrent subscription purchases for this driver
            await SubscriptionModel.acquireDriverPurchaseLock(req.user.id, client);

            const plan = await SubscriptionModel.getPlanById(String(plan_id).trim(), client);
            if (!plan || !plan.is_active) {
                throw createHttpError("Subscription plan not found or inactive", 404);
            }

            const { shouldDebitWallet, paymentMethod, pricePaid } = resolvePurchasePlanPaymentTerms(plan);

            // Lazily mark any expired active rows so historical expired records never appear active or block purchase
            await SubscriptionModel.expireStaleSubscriptionsForDriver(req.user.id, client);

            // Prevent overlapping active subscriptions for the same driver
            const existingActive = await SubscriptionModel.getUsableActiveSubscription(req.user.id, client, { forUpdate: true });
            if (existingActive) {
                throw createHttpError(
                    `You already have an active subscription (${existingActive.plan_name}) valid until ${new Date(existingActive.expires_at).toISOString()}`,
                    409
                );
            }

            // Preload cross-DB MLM context and weekly ride qualification BEFORE acquiring financial settings or wallet locks
            const mlmState = await preloadMlmContextAndRides({ driverUserId: req.user.id, plan });
            let preloadedCandidates = null;
            const lockUserIds = [];
            if (shouldDebitWallet) {
                lockUserIds.push(req.user.id);
            }
            if (!mlmState.earlyResult) {
                preloadedCandidates = await collectMlmCandidateRecipients({
                    driverUserId: req.user.id,
                    context: mlmState.context,
                    levelAmountByDepth: mlmState.levelAmountByDepth,
                    totalLevelSum: mlmState.totalLevelSum,
                    minWeeklyRides: mlmState.minWeeklyRides,
                    weeklyRideCounts: mlmState.weeklyRideCounts,
                    client
                });
                lockUserIds.push(req.user.id, ...preloadedCandidates.candidateMap.values());
            }

            // Acquire platform_financial_settings FOR SHARE once, then lock buyer + all candidate wallets together in ascending user_id order
            const { thresholds: prelockedThresholds, lockedWallets } = await acquireUnifiedWalletLocksInOrder({
                userIds: lockUserIds,
                client
            });

            const buyerKey = String(req.user.id || "").trim().toLowerCase();
            const prelockedBuyerWallet = lockedWallets.get(buyerKey) || null;

            let walletBalanceAfter = 0;
            if (shouldDebitWallet) {
                const debitResult = await WalletModel.modifyBalance({
                    userId: req.user.id,
                    user_type: "driver",
                    amount: pricePaid,
                    txn_type: "debit",
                    category: "subscription_fee",
                    reference_id: plan.id,
                    description: `Purchased subscription pass: ${plan.name} (Rs ${pricePaid})`,
                    client,
                    prelockedThresholds,
                    prelockedWallet: prelockedBuyerWallet
                });
                walletBalanceAfter = debitResult.balance_after;
                if (prelockedBuyerWallet) {
                    prelockedBuyerWallet.current_balance = walletBalanceAfter;
                }
            } else if (prelockedBuyerWallet) {
                walletBalanceAfter = Number(prelockedBuyerWallet.current_balance ?? 0);
            } else {
                const walletRes = await client.query(
                    "SELECT current_balance FROM wallets WHERE user_id = $1 LIMIT 1",
                    [req.user.id]
                );
                walletBalanceAfter = walletRes.rows[0] ? Number(walletRes.rows[0].current_balance) : 0;
            }

            const createdSubscription = await SubscriptionModel.createSubscription({
                driver_user_id: req.user.id,
                plan_id: plan.id,
                payment_method: paymentMethod,
                price_paid: pricePaid,
                duration_days: plan.duration_days,
                duration_hours: plan.duration_hours
            }, client);

            const incentiveSummary = await distributeSubscriptionIncentives({
                driverUserId: req.user.id,
                subscriptionId: createdSubscription.id,
                plan,
                client,
                preloadedMlm: mlmState,
                preloadedCandidates,
                prelockedThresholds,
                prelockedWallets: lockedWallets
            });

            await client.query("COMMIT");

            const subscription = SubscriptionModel.formatSubscriptionRecord({
                ...createdSubscription,
                plan_name: plan.name,
                max_bookings: plan.max_bookings,
                plan_type: plan.plan_type,
                duration_days: plan.duration_days,
                duration_hours: plan.duration_hours
            });

            return success(res, `Subscription '${plan.name}' activated successfully! You can now accept rides with 0% platform commission.`, {
                subscription,
                wallet_balance: walletBalanceAfter,
                incentives_distributed: incentiveSummary.distributed,
                passenger_referral_bonus: incentiveSummary.passenger_bonus,
                mlm_qualification: {
                    fee_qualified: incentiveSummary.mlm_fee_qualified,
                    actual_equivalent_fee_pkr: incentiveSummary.actual_equivalent_fee,
                    reference_fee_pkr: incentiveSummary.reference_fee_pkr,
                    reference_duration_hours: incentiveSummary.reference_duration_hours,
                    negative_threshold_pkr: incentiveSummary.negative_threshold_pkr ?? null,
                    mlm_skipped: incentiveSummary.mlm_skipped,
                    skip_reason: incentiveSummary.mlm_skip_reason
                }
            }, 201);
        } catch (err) {
            await client.query("ROLLBACK").catch(() => { });
            return error(res, err.message, err.statusCode || 400);
        } finally {
            client.release();
        }
    },

    // GET /api/v1/subscriptions/active
    async getActiveSubscription(req, res) {
        try {
            const active = await SubscriptionModel.getActiveSubscription(req.user.id);
            if (!active) {
                return success(res, "No active subscription found", { has_active_subscription: false });
            }
            return success(res, "Active subscription retrieved", {
                has_active_subscription: true,
                subscription: active
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/subscriptions/history
    async getHistory(req, res) {
        try {
            const history = await SubscriptionModel.getDriverHistory(req.user.id);
            return success(res, "Subscription history retrieved", history);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

Object.defineProperties(SubscriptionController, {
    isWalletEligibleForMlm: { value: isWalletEligibleForMlm },
    evaluateSubscriptionFeeQualification: { value: evaluateSubscriptionFeeQualification },
    distributeSubscriptionIncentives: { value: distributeSubscriptionIncentives }
});

module.exports = SubscriptionController;
