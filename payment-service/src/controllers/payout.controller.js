const PayoutModel = require("../models/payout.model");
const WalletModel = require("../models/wallet.model");
const SettingsModel = require("../models/settings.model");
const { success, error } = require("../utils/response");

const titleStatus = (value) => String(value || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
const enumStatus = (value) => String(value || "").trim().toLowerCase().replace(/\s+/g, "_");

const PayoutController = {
    // POST /api/v1/payouts/request (Driver requests withdrawal)
    async requestPayout(req, res) {
        try {
            const settings = await SettingsModel.requireFinancialSettings();
            const minWithdrawal = Number(settings.min_withdrawal_amount);
            if (!Number.isFinite(minWithdrawal) || minWithdrawal <= 0) {
                return error(res, "Minimum withdrawal amount is not configured in Dashboard Settings", 503);
            }

            const { amount, payout_method, bank_name, account_title, account_number_iban } = req.body;

            const withdrawAmount = Number(amount);
            if (!withdrawAmount || withdrawAmount < minWithdrawal) {
                return error(res, `Minimum withdrawal payout amount is Rs ${minWithdrawal}`, 400);
            }

            const validMethods = ["jazzcash", "easypaisa", "bank_transfer"];
            if (!payout_method || !validMethods.includes(payout_method)) {
                return error(res, `Invalid payout method. Allowed: ${validMethods.join(", ")}`, 400);
            }

            if (!account_title || !account_number_iban) {
                return error(res, "Account title and account number / IBAN are required", 400);
            }

            // 1. Hold / debit requested amount from driver wallet
            const debitResult = await WalletModel.modifyBalance({
                userId: req.user.id,
                amount: withdrawAmount,
                txn_type: "debit",
                category: "withdrawal_payout",
                description: `Payout withdrawal request held for ${payout_method.toUpperCase()}`
            });

            // 2. Queue payout request for admin review
            const payout = await PayoutModel.createPayoutRequest({
                driver_user_id: req.user.id,
                amount: withdrawAmount,
                payout_method,
                bank_name,
                account_title,
                account_number_iban
            });

            return success(res, "Payout withdrawal request submitted. Waiting for finance review.", {
                payout,
                remaining_wallet_balance: debitResult.balance_after
            }, 201);
        } catch (err) {
            return error(res, err.message, err.statusCode || 400);
        }
    },

    // GET /api/v1/admin/payout-requests
    async adminListPayouts(req, res) {
        try {
            const { status, limit, offset } = req.query;
            const payouts = await PayoutModel.listPayoutRequests({
                status: status ? enumStatus(status) : status,
                limit: parseInt(limit, 10) || 20,
                offset: parseInt(offset, 10) || 0
            });
            return success(res, "Payout requests retrieved", payouts.map((row) => ({ ...row, status: titleStatus(row.status) })));
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/admin/payout-requests/:id/status
    async adminProcessPayout(req, res) {
        try {
            const payoutId = req.params.id;
            const { rejection_reason } = req.body || {};
            const status = enumStatus((req.body || {}).status);

            if (!["approved", "rejected"].includes(status)) {
                return error(res, "Status must be 'approved' or 'rejected'", 400);
            }

            const payout = await PayoutModel.getById(payoutId);
            if (!payout) return error(res, "Payout request not found", 404);
            if (payout.status !== "pending") return error(res, "Payout has already been processed", 400);

            // If rejected, refund the held balance back into driver's wallet
            if (status === "rejected") {
                await WalletModel.modifyBalance({
                    userId: payout.driver_user_id,
                    amount: Number(payout.amount),
                    txn_type: "credit",
                    category: "admin_manual_adjustment",
                    reference_id: payout.id,
                    description: `Refund for rejected payout: ${rejection_reason || "Rejected by finance"}`
                });
            }

            const updated = await PayoutModel.updateStatus(payoutId, {
                status,
                rejection_reason: rejection_reason || null,
                adminId: req.admin ? req.admin.id : null
            });

            return success(res, `Payout marked as ${status}`, updated ? { ...updated, status: titleStatus(updated.status) } : updated);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = PayoutController;
