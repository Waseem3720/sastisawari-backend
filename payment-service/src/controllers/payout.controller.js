const crypto = require("crypto");
const db = require("../config/db");
const PayoutModel = require("../models/payout.model");
const WalletModel = require("../models/wallet.model");
const GatewayModel = require("../models/gateway.model");
const SettingsModel = require("../models/settings.model");
const { initiatePayoutTransfer } = require("../utils/pkGateways");
const { success, error } = require("../utils/response");

const titleStatus = (value) => String(value || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
const enumStatus = (value) => String(value || "").trim().toLowerCase().replace(/\s+/g, "_");

function verifyPayoutCallbackSignature(body, gatewayConfig) {
    const salt = String(gatewayConfig?.integrity_salt || "").trim();
    if (!salt) return true;
    const provided = body.signature || body.checksum;
    if (!provided) return false;
    const ref = String(body.transfer_ref || body.provider_transfer_ref || body.payout_id || "");
    const status = String(body.status || "");
    const expected = crypto.createHmac("sha256", salt).update(`${ref}:${status}`).digest("hex");
    const a = Buffer.from(expected.toLowerCase(), "utf8");
    const b = Buffer.from(String(provided).trim().toLowerCase(), "utf8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

const PayoutController = {
    // POST /api/v1/payouts/request (Driver requests withdrawal)
    async requestPayout(req, res) {
        const client = await db.pool.connect();
        try {
            const settings = await SettingsModel.requireFinancialSettings();
            const minWithdrawal = Number(settings.min_withdrawal_amount);
            if (!Number.isFinite(minWithdrawal) || minWithdrawal <= 0) {
                return error(res, "Minimum withdrawal amount is not configured in Dashboard Settings", 503);
            }

            const { amount, payout_method, bank_name, account_title, account_number_iban } = req.body || {};

            const withdrawAmount = Number(amount);
            if (!Number.isFinite(withdrawAmount) || withdrawAmount < minWithdrawal) {
                return error(res, `Minimum withdrawal payout amount is Rs ${minWithdrawal}`, 400);
            }

            const validMethods = ["jazzcash", "easypaisa", "bank_transfer"];
            if (!payout_method || !validMethods.includes(payout_method)) {
                return error(res, `Invalid payout method. Allowed: ${validMethods.join(", ")}`, 400);
            }

            if (!account_title || !account_number_iban) {
                return error(res, "Account title and account number / IBAN are required", 400);
            }

            await client.query("BEGIN");

            const debitResult = await WalletModel.modifyBalance({
                userId: req.user.id,
                user_type: "driver",
                amount: withdrawAmount,
                txn_type: "debit",
                category: "withdrawal_payout",
                description: `Payout withdrawal request held for ${payout_method.toUpperCase()}`,
                client
            });

            const payout = await PayoutModel.createPayoutRequest({
                driver_user_id: req.user.id,
                amount: withdrawAmount,
                payout_method,
                bank_name,
                account_title,
                account_number_iban
            }, client);

            await client.query("COMMIT");
            return success(res, "Payout withdrawal request submitted. Waiting for finance review.", {
                payout,
                remaining_wallet_balance: debitResult.balance_after
            }, 201);
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            return error(res, err.message, err.statusCode || 400);
        } finally {
            client.release();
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

    // PUT / POST /api/v1/admin/payout-requests/:id/status
    async adminProcessPayout(req, res) {
        const client = await db.pool.connect();
        try {
            const payoutId = req.params.id;
            const { rejection_reason } = req.body || {};
            const status = enumStatus((req.body || {}).status);

            if (!["approved", "rejected"].includes(status)) {
                return error(res, "Status must be 'approved' or 'rejected'", 400);
            }

            await client.query("BEGIN");
            const payout = await PayoutModel.lockById(payoutId, client);
            if (!payout) {
                await client.query("ROLLBACK");
                return error(res, "Payout request not found", 404);
            }
            if (payout.status !== "pending") {
                await client.query("ROLLBACK");
                return error(res, "Payout has already been processed", 400);
            }

            const adminId = req.admin ? req.admin.id : null;

            if (status === "rejected") {
                await WalletModel.modifyBalance({
                    userId: payout.driver_user_id,
                    user_type: "driver",
                    amount: Number(payout.amount),
                    txn_type: "credit",
                    category: "admin_manual_adjustment",
                    reference_id: payout.id,
                    description: `Refund for rejected payout: ${rejection_reason || "Rejected by finance"}`,
                    authorized_by_admin_id: adminId,
                    client
                });

                const updated = await PayoutModel.updateStatus(payoutId, {
                    status: "rejected",
                    rejection_reason: rejection_reason || null,
                    adminId,
                    reconciliation_status: "reconciled"
                }, client);

                await client.query("COMMIT");
                return success(res, "Payout marked as rejected", updated ? { ...updated, status: titleStatus(updated.status) } : updated);
            }

            const gatewayConfig = ["jazzcash", "easypaisa"].includes(payout.payout_method)
                ? await GatewayModel.getGatewayConfig(payout.payout_method)
                : null;

            const transfer = await initiatePayoutTransfer({ payout, gatewayConfig });

            const updated = await PayoutModel.updateStatus(payoutId, {
                status: "approved",
                rejection_reason: null,
                adminId,
                provider_transfer_ref: transfer.provider_transfer_ref,
                reconciliation_status: transfer.reconciliation_status,
                raw_provider_response: transfer.raw
            }, client);

            await client.query("COMMIT");
            return success(res, "Payout marked as approved", updated ? { ...updated, status: titleStatus(updated.status) } : updated);
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            return error(res, err.message, err.statusCode || 500);
        } finally {
            client.release();
        }
    },

    // POST /api/v1/admin/payout-requests/:id/reconcile
    async adminReconcilePayout(req, res) {
        const client = await db.pool.connect();
        try {
            const { reconciliation_status, provider_transfer_ref, failure_reason, raw_response } = req.body || {};
            const normalizedRec = String(reconciliation_status || "").trim().toLowerCase();
            if (!["settled", "failed", "reversed"].includes(normalizedRec)) {
                return error(res, "reconciliation_status must be 'settled', 'failed', or 'reversed'", 400);
            }

            await client.query("BEGIN");
            const payout = await PayoutModel.lockById(req.params.id, client);
            if (!payout) {
                await client.query("ROLLBACK");
                return error(res, "Payout request not found", 404);
            }
            if (payout.status !== "approved" && normalizedRec === "settled") {
                await client.query("ROLLBACK");
                return error(res, "Only approved payouts can be marked settled", 400);
            }

            const adminId = req.admin ? req.admin.id : null;
            let finalStatus = payout.status;
            let refunded = false;

            if ((normalizedRec === "failed" || normalizedRec === "reversed") && payout.status !== "rejected") {
                finalStatus = "rejected";
                refunded = true;
                await WalletModel.modifyBalance({
                    userId: payout.driver_user_id,
                    user_type: "driver",
                    amount: Number(payout.amount),
                    txn_type: "credit",
                    category: "admin_manual_adjustment",
                    reference_id: payout.id,
                    description: `Refund for ${normalizedRec} payout disbursement: ${failure_reason || "Transfer failed"}`,
                    authorized_by_admin_id: adminId,
                    client
                });
            }

            const updated = await PayoutModel.updateStatus(payout.id, {
                status: finalStatus,
                rejection_reason: normalizedRec === "settled" ? null : (failure_reason || `Disbursement ${normalizedRec}`),
                adminId,
                provider_transfer_ref: provider_transfer_ref || null,
                reconciliation_status: normalizedRec,
                raw_provider_response: raw_response || null
            }, client);

            await client.query("COMMIT");
            return success(res, `Payout reconciled as ${normalizedRec}`, {
                ...updated,
                status: titleStatus(updated.status),
                refunded
            });
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            return error(res, err.message, err.statusCode || 500);
        } finally {
            client.release();
        }
    },

    // POST /api/v1/payouts/callback/:provider
    async handlePayoutCallback(req, res) {
        const client = await db.pool.connect();
        try {
            const provider = String(req.params.provider || "").trim().toLowerCase();
            if (!["jazzcash", "easypaisa", "bank_transfer"].includes(provider)) {
                return error(res, "Unsupported payout provider", 400);
            }

            const body = req.body || {};
            const transferRef = String(body.transfer_ref || body.provider_transfer_ref || "").trim();
            const payoutId = body.payout_id || null;
            if (!transferRef && !payoutId) {
                return error(res, "transfer_ref or payout_id is required", 400);
            }

            const gatewayConfig = ["jazzcash", "easypaisa"].includes(provider)
                ? await GatewayModel.getGatewayConfig(provider)
                : null;
            if (gatewayConfig && !verifyPayoutCallbackSignature(body, gatewayConfig)) {
                return error(res, "Invalid payout callback signature", 403);
            }

            const outcome = String(body.status || "").trim().toLowerCase();
            if (!["settled", "completed", "success", "failed", "reversed"].includes(outcome)) {
                return error(res, "Unsupported payout callback status", 400);
            }

            const recStatus = outcome === "failed" || outcome === "reversed" ? outcome : "settled";

            await client.query("BEGIN");
            const payout = payoutId
                ? await PayoutModel.lockById(payoutId, client)
                : await PayoutModel.lockByTransferRef(transferRef, client);

            if (!payout) {
                await client.query("ROLLBACK");
                return error(res, "Payout record not found", 404);
            }

            if (payout.reconciliation_status === recStatus && (recStatus === "settled" || payout.status === "rejected")) {
                await client.query("COMMIT");
                return success(res, "Payout callback already processed", {
                    payout_id: payout.id,
                    status: titleStatus(payout.status),
                    reconciliation_status: payout.reconciliation_status,
                    already_processed: true
                });
            }

            let nextStatus = payout.status;
            let refunded = false;
            if (recStatus !== "settled" && payout.status !== "rejected") {
                nextStatus = "rejected";
                refunded = true;
                await WalletModel.modifyBalance({
                    userId: payout.driver_user_id,
                    user_type: "driver",
                    amount: Number(payout.amount),
                    txn_type: "credit",
                    category: "admin_manual_adjustment",
                    reference_id: payout.id,
                    description: `Automatic refund for ${recStatus} payout (${transferRef || payout.id})`,
                    client
                });
            }

            const updated = await PayoutModel.updateStatus(payout.id, {
                status: nextStatus,
                rejection_reason: recStatus === "settled" ? null : (body.reason || `Provider reported ${recStatus}`),
                provider_transfer_ref: transferRef || null,
                reconciliation_status: recStatus,
                raw_provider_response: body
            }, client);

            await client.query("COMMIT");
            return success(res, `Payout callback processed (${recStatus})`, {
                payout_id: updated.id,
                status: titleStatus(updated.status),
                reconciliation_status: updated.reconciliation_status,
                refunded
            });
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            return error(res, err.message, err.statusCode || 500);
        } finally {
            client.release();
        }
    },

    // GET /api/v1/payouts/bank-account (Driver retrieves saved bank account & payout history)
    async getBankAccount(req, res) {
        try {
            const [bankAccount, payouts] = await Promise.all([
                PayoutModel.getBankAccountByUserId(req.user.id),
                PayoutModel.listPayoutsByDriverUserId(req.user.id, { limit: 20 })
            ]);
            return success(res, "Driver bank account retrieved", {
                bank_account: bankAccount,
                payout_history: payouts.map((row) => ({ ...row, status: titleStatus(row.status) }))
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // PUT /api/v1/payouts/bank-account (Driver saves or updates bank account details)
    async upsertBankAccount(req, res) {
        try {
            const { bank_name, account_title, account_number, iban, branch } = req.body || {};

            const cleanBankName = String(bank_name || "").trim();
            const cleanTitle = String(account_title || "").trim();
            const cleanAccNo = account_number !== undefined && account_number !== null && String(account_number).trim() !== ""
                ? String(account_number).trim()
                : null;
            const cleanIban = iban !== undefined && iban !== null && String(iban).trim() !== ""
                ? String(iban).trim().toUpperCase()
                : null;
            const cleanBranch = branch !== undefined && branch !== null && String(branch).trim() !== ""
                ? String(branch).trim()
                : null;

            if (!cleanBankName || cleanBankName.length > 100) {
                return error(res, "bank_name is required (max 100 characters)", 400);
            }
            if (!cleanTitle || cleanTitle.length > 100) {
                return error(res, "account_title is required (max 100 characters)", 400);
            }
            if (!cleanAccNo && !cleanIban) {
                return error(res, "At least one of account_number or iban is required", 400);
            }
            if (cleanAccNo && cleanAccNo.length > 50) {
                return error(res, "account_number cannot exceed 50 characters", 400);
            }
            if (cleanIban && cleanIban.length > 50) {
                return error(res, "iban cannot exceed 50 characters", 400);
            }
            if (cleanBranch && cleanBranch.length > 120) {
                return error(res, "branch cannot exceed 120 characters", 400);
            }

            const saved = await PayoutModel.upsertBankAccount({
                driver_user_id: req.user.id,
                bank_name: cleanBankName,
                account_title: cleanTitle,
                account_number: cleanAccNo,
                iban: cleanIban,
                branch: cleanBranch
            });

            return success(res, "Bank account saved successfully", {
                bank_account: saved
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = PayoutController;
