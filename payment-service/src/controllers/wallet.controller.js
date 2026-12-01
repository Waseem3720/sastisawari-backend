const WalletModel = require("../models/wallet.model");
const GatewayModel = require("../models/gateway.model");
const SettingsModel = require("../models/settings.model");
const { success, error } = require("../utils/response");

const WalletController = {
    // GET /api/v1/wallet/balance
    async getBalance(req, res) {
        try {
            const userType = req.user.primary_role === "driver" ? "driver" : "passenger";
            const wallet = await WalletModel.getOrCreateWallet(req.user.id, userType);

            return success(res, "Wallet balance retrieved", {
                wallet_id: wallet.id,
                current_balance: Number(wallet.current_balance),
                currency: wallet.currency,
                negative_threshold: Number(wallet.negative_threshold),
                is_locked: wallet.is_locked
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/wallet/transactions
    async getTransactions(req, res) {
        try {
            const wallet = await WalletModel.getWalletByUserId(req.user.id);
            if (!wallet) return error(res, "Wallet not found", 404);

            const { limit, offset, category } = req.query;
            const txns = await WalletModel.getTransactions(wallet.id, {
                limit: parseInt(limit, 10) || 20,
                offset: parseInt(offset, 10) || 0,
                category: category || null
            });

            return success(res, "Transactions retrieved", txns);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/wallet/topup (Configured Pakistani payment gateway deposit)
    async topupWallet(req, res) {
        try {
            const settings = await SettingsModel.requireFinancialSettings();
            const minDeposit = Number(settings.min_deposit_amount);
            if (!Number.isFinite(minDeposit) || minDeposit <= 0) {
                return error(res, "Minimum deposit amount is not configured in Dashboard Settings", 503);
            }

            const { amount, gateway, gateway_txn_ref } = req.body || {};
            const normalizedGateway = String(gateway || "").trim().toLowerCase();
            if (!normalizedGateway) {
                return error(res, "Payment gateway is required", 400);
            }

            const gatewayConfig = await GatewayModel.getGatewayConfig(normalizedGateway);
            if (!gatewayConfig) {
                return error(res, `Payment gateway '${normalizedGateway}' is not enabled or configured in Dashboard Settings`, 503);
            }

            const depositAmount = Number(amount);
            if (!depositAmount || depositAmount < minDeposit) {
                return error(res, `Minimum deposit amount is Rs ${minDeposit}`, 400);
            }

            const txnRef = String(gateway_txn_ref || "").trim();
            if (!txnRef) {
                return error(res, "gateway_txn_ref is required", 400);
            }

            // 1. Log payment gateway attempt
            const paymentLog = await GatewayModel.logPayment({
                user_id: req.user.id,
                gateway: normalizedGateway,
                amount: depositAmount,
                gateway_txn_ref: txnRef,
                status: "completed"
            });

            // 2. Credit digital wallet with double-entry audit
            const result = await WalletModel.modifyBalance({
                userId: req.user.id,
                amount: depositAmount,
                txn_type: "credit",
                category: "deposit",
                reference_id: paymentLog.id,
                description: `Digital wallet deposit via ${normalizedGateway.toUpperCase()}`
            });

            return success(res, `Successfully deposited Rs ${depositAmount} into your wallet!`, {
                balance_before: result.balance_before,
                balance_after: result.balance_after,
                transaction: result.transaction
            }, 201);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // POST /api/v1/admin/wallets/manual-adjustment
    async adminManualAdjustment(req, res) {
        try {
            const { user_id, amount, txn_type, description } = req.body;

            if (!req.admin || !req.admin.id) {
                return error(res, "Admin authentication required", 401);
            }

            if (!user_id || !amount || !txn_type) {
                return error(res, "user_id, amount, and txn_type (credit/debit) are required", 400);
            }

            const result = await WalletModel.modifyBalance({
                userId: user_id,
                amount: Number(amount),
                txn_type,
                category: "admin_manual_adjustment",
                description: description || "Administrative ledger adjustment",
                authorized_by_admin_id: req.admin.id
            });

            return success(res, `Admin manual adjustment of Rs ${amount} applied successfully`, result);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = WalletController;
