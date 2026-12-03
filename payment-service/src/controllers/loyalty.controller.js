const db = require("../config/db");
const LoyaltyModel = require("../models/loyalty.model");
const WalletModel = require("../models/wallet.model");
const SettingsModel = require("../models/settings.model");
const { success, error } = require("../utils/response");

const LoyaltyController = {
    // GET /api/v1/loyalty/summary
    async getSummary(req, res) {
        try {
            const settings = await SettingsModel.requireFinancialSettings();
            const rate = Number(settings.loyalty_conversion_rate);
            const minRedeemable = Number(settings.min_redeemable_points);
            if (!Number.isFinite(rate) || rate <= 0 || !Number.isFinite(minRedeemable) || minRedeemable <= 0) {
                return error(res, "Loyalty settings are not configured in Dashboard Settings", 503);
            }

            const account = await LoyaltyModel.getOrCreateAccount(req.user.id);
            return success(res, "Loyalty points summary retrieved", {
                points_balance: account.points_balance,
                lifetime_points_earned: account.lifetime_points_earned,
                lifetime_points_redeemed: account.lifetime_points_redeemed,
                loyalty_conversion_rate: rate,
                min_redeemable_points: minRedeemable,
                conversion_rate: `${rate} Points = Rs 1`
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // POST /api/v1/loyalty/convert (Redeem points into wallet currency)
    async convertPoints(req, res) {
        try {
            const settings = await SettingsModel.requireFinancialSettings();
            const rate = Number(settings.loyalty_conversion_rate);
            const minRedeemable = Number(settings.min_redeemable_points);
            if (!Number.isFinite(rate) || rate <= 0 || !Number.isFinite(minRedeemable) || minRedeemable <= 0) {
                return error(res, "Loyalty settings are not configured in Dashboard Settings", 503);
            }

            const { points } = req.body;
            const pointsToRedeem = parseInt(points, 10);

            if (!pointsToRedeem || pointsToRedeem < minRedeemable) {
                return error(res, `Minimum redeemable loyalty points is ${minRedeemable} points`, 400);
            }

            const walletCreditAmount = Math.floor(pointsToRedeem / rate);
            if (walletCreditAmount <= 0) {
                return error(res, `At least ${rate} points are required to redeem Rs 1`, 400);
            }

            // Deduct points and credit wallet atomically
            const client = await db.pool.connect();
            let updatedAccount;
            let walletResult;
            try {
                await client.query("BEGIN");
                updatedAccount = await LoyaltyModel.redeemPoints(req.user.id, pointsToRedeem, client);
                walletResult = await WalletModel.modifyBalance({
                    userId: req.user.id,
                    user_type: "passenger",
                    amount: walletCreditAmount,
                    txn_type: "credit",
                    category: "loyalty_conversion",
                    description: `Converted ${pointsToRedeem} loyalty points into Rs ${walletCreditAmount}`,
                    client
                });
                await client.query("COMMIT");
            } catch (txErr) {
                await client.query("ROLLBACK").catch(() => {});
                throw txErr;
            } finally {
                client.release();
            }

            return success(res, `Redeemed ${pointsToRedeem} points for Rs ${walletCreditAmount} wallet credit!`, {
                remaining_points: updatedAccount.points_balance,
                new_wallet_balance: walletResult.balance_after
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 400);
        }
    }
};

module.exports = LoyaltyController;
