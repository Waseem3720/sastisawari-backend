const SubscriptionModel = require("../models/subscription.model");
const WalletModel = require("../models/wallet.model");
const { success, error } = require("../utils/response");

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
        try {
            const { plan_id } = req.body;
            if (!plan_id) return error(res, "plan_id is required", 400);

            const plan = await SubscriptionModel.getPlanById(plan_id);
            if (!plan || !plan.is_active) {
                return error(res, "Subscription plan not found or inactive", 404);
            }

            const price = Number(plan.price_pkr);

            // 1. Debit driver wallet for plan price
            const debitResult = await WalletModel.modifyBalance({
                userId: req.user.id,
                amount: price,
                txn_type: "debit",
                category: "subscription_fee",
                reference_id: plan.id,
                description: `Purchased subscription pass: ${plan.name} (Rs ${price})`
            });

            // 2. Activate driver subscription record
            const subscription = await SubscriptionModel.createSubscription({
                driver_user_id: req.user.id,
                plan_id: plan.id,
                payment_method: "wallet",
                price_paid: price,
                duration_days: plan.duration_days,
                duration_hours: plan.duration_hours
            });

            return success(res, `Subscription '${plan.name}' activated successfully! You can now accept rides with 0% platform commission.`, {
                subscription,
                wallet_balance: debitResult.balance_after
            }, 201);
        } catch (err) {
            return error(res, err.message, 400);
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
