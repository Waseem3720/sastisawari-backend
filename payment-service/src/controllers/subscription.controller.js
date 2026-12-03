const db = require("../config/db");
const identityDb = require("../config/identityDb");
const SubscriptionModel = require("../models/subscription.model");
const WalletModel = require("../models/wallet.model");
const SettingsModel = require("../models/settings.model");
const { success, error } = require("../utils/response");

async function distributeSubscriptionIncentives({ driverUserId, subscriptionId, client }) {
    const finSettings = await SettingsModel.getFinancialSettings();
    const businessModel = finSettings?.business_model || "subscription_only";
    if (businessModel === "commission") {
        return { distributed: 0, passenger_bonus: 0 };
    }

    const context = await identityDb.getIncentiveDistributionContext(driverUserId);
    if (!context || !context.enabled || !context.levels.length) {
        return { distributed: 0, passenger_bonus: 0 };
    }

    const existingMlm = await client.query(
        "SELECT 1 FROM mlm_fee_distributions WHERE subscription_id = $1 LIMIT 1",
        [subscriptionId]
    );
    if (existingMlm.rows[0]) {
        return { distributed: 0, passenger_bonus: 0, duplicate: true };
    }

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

    let distributed = 0;
    for (const upline of context.uplines) {
        const amount = levelAmountByDepth.get(Number(upline.depth));
        if (!amount || amount <= 0) continue;

        await WalletModel.modifyBalance({
            userId: upline.ancestor_driver_id,
            user_type: "driver",
            amount,
            txn_type: "credit",
            category: "mlm_referral_credit",
            reference_id: String(subscriptionId),
            description: `Level ${upline.depth} MLM referral credit from driver subscription`,
            client
        });
        await client.query(
            `INSERT INTO mlm_fee_distributions (
                subscription_id, source_driver_user_id, beneficiary_user_id, depth_level, distributed_amount, qualification_status
             ) VALUES ($1, $2, $3, $4, $5, 'qualified')`,
            [subscriptionId, driverUserId, upline.ancestor_driver_id, upline.depth, amount]
        );
        distributed += amount;
    }

    let passengerBonus = 0;
    if (context.referrer && context.referrer.primary_role === "passenger" && totalLevelSum > 0) {
        const paidBefore = await client.query(
            `SELECT 1 FROM wallet_transactions
             WHERE category = 'passenger_referral_reward' AND reference_id = $1
             LIMIT 1`,
            [String(driverUserId)]
        );
        if (!paidBefore.rows[0]) {
            await WalletModel.modifyBalance({
                userId: context.referrer.id,
                user_type: "passenger",
                amount: totalLevelSum,
                txn_type: "credit",
                category: "passenger_referral_reward",
                reference_id: String(driverUserId),
                description: `One-time referral bonus on referred driver's first subscription`,
                client
            });
            passengerBonus = totalLevelSum;
        }
    }

    return { distributed, passenger_bonus: passengerBonus };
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

    // POST /api/v1/subscriptions/purchase (Driver purchases pass using wallet)
    async purchaseSubscription(req, res) {
        const { plan_id } = req.body || {};
        if (!plan_id) return error(res, "plan_id is required", 400);

        const client = await db.pool.connect();
        try {
            const plan = await SubscriptionModel.getPlanById(plan_id);
            if (!plan || !plan.is_active) {
                return error(res, "Subscription plan not found or inactive", 404);
            }

            const price = Number(plan.price_pkr);
            await client.query("BEGIN");

            const debitResult = await WalletModel.modifyBalance({
                userId: req.user.id,
                user_type: "driver",
                amount: price,
                txn_type: "debit",
                category: "subscription_fee",
                reference_id: plan.id,
                description: `Purchased subscription pass: ${plan.name} (Rs ${price})`,
                client
            });

            const subscription = await SubscriptionModel.createSubscription({
                driver_user_id: req.user.id,
                plan_id: plan.id,
                payment_method: "wallet",
                price_paid: price,
                duration_days: plan.duration_days,
                duration_hours: plan.duration_hours
            }, client);

            const incentiveSummary = await distributeSubscriptionIncentives({
                driverUserId: req.user.id,
                subscriptionId: subscription.id,
                client
            });

            await client.query("COMMIT");
            return success(res, `Subscription '${plan.name}' activated successfully! You can now accept rides with 0% platform commission.`, {
                subscription,
                wallet_balance: debitResult.balance_after,
                incentives_distributed: incentiveSummary.distributed,
                passenger_referral_bonus: incentiveSummary.passenger_bonus
            }, 201);
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            return error(res, err.message, 400);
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

module.exports = SubscriptionController;
