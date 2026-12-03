const crypto = require("crypto");
const db = require("../config/db");
const WalletModel = require("../models/wallet.model");
const GatewayModel = require("../models/gateway.model");
const SettingsModel = require("../models/settings.model");
const {
    verifyCallbackSignature,
    initiateTopupRequest,
    inquireTopupTransaction
} = require("../utils/pkGateways");
const { success, error } = require("../utils/response");

const TOPUP_GATEWAYS = new Set(["easypaisa", "jazzcash"]);

function verifyGatewaySignature({ gateway, amount, txnRef, userId, integritySalt, providedSignature }) {
    const payload = `${gateway}:${amount.toFixed(2)}:${txnRef}:${userId}`;
    const expected = crypto.createHmac("sha256", String(integritySalt)).update(payload).digest("hex");
    const providedBuf = Buffer.from(String(providedSignature || "").trim().toLowerCase(), "utf8");
    const expectedBuf = Buffer.from(expected.toLowerCase(), "utf8");
    if (providedBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

async function settleTopupInTx({ client, paymentLog, gateway, depositAmount, userId, userType, rawResponse, gatewayTxnRef }) {
    const settledLog = paymentLog
        ? await GatewayModel.updatePaymentStatus(paymentLog.id, "completed", gatewayTxnRef, rawResponse, client)
        : await GatewayModel.logPayment({
            user_id: userId,
            gateway,
            amount: depositAmount,
            gateway_txn_ref: gatewayTxnRef,
            status: "completed",
            raw_response: rawResponse
        }, client);

    const result = await WalletModel.modifyBalance({
        userId,
        user_type: userType,
        amount: depositAmount,
        txn_type: "credit",
        category: "deposit",
        reference_id: settledLog.id,
        description: `Digital wallet deposit via ${gateway.toUpperCase()}`,
        client
    });

    return { paymentLog: settledLog, walletResult: result };
}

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

            const { amount, gateway, gateway_txn_ref, gateway_signature, verify_with_provider } = req.body || {};
            const normalizedGateway = String(gateway || "").trim().toLowerCase();
            if (!TOPUP_GATEWAYS.has(normalizedGateway)) {
                return error(res, "Wallet top-up is only supported via 'easypaisa' or 'jazzcash'", 400);
            }

            const gatewayConfig = await GatewayModel.getGatewayConfig(normalizedGateway);
            if (!gatewayConfig || !String(gatewayConfig.store_id || "").trim()) {
                return error(res, `Payment gateway '${normalizedGateway}' is not enabled or configured with merchant credentials in Dashboard Settings`, 503);
            }

            const depositAmount = Number(amount);
            if (!Number.isFinite(depositAmount) || depositAmount < minDeposit) {
                return error(res, `Minimum deposit amount is Rs ${minDeposit}`, 400);
            }

            const txnRef = String(gateway_txn_ref || "").trim();
            if (!txnRef) {
                return error(res, "gateway_txn_ref is required", 400);
            }

            const isSandbox = Boolean(gatewayConfig.is_sandbox);
            let verifiedViaProvider = false;
            let providerRaw = null;

            if (!isSandbox) {
                if (!String(gatewayConfig.integrity_salt || "").trim()) {
                    return error(res, `Gateway '${normalizedGateway}' integrity_salt is missing for production verification`, 503);
                }
                if (gateway_signature) {
                    const validSig = verifyGatewaySignature({
                        gateway: normalizedGateway,
                        amount: depositAmount,
                        txnRef,
                        userId: req.user.id,
                        integritySalt: gatewayConfig.integrity_salt,
                        providedSignature: gateway_signature
                    });
                    if (!validSig) {
                        return error(res, "Invalid payment gateway signature", 403);
                    }
                } else if (verify_with_provider === true) {
                    const inquiry = await inquireTopupTransaction({
                        gateway: normalizedGateway,
                        gatewayConfig,
                        txnRef
                    });
                    if (!inquiry.settled) {
                        return error(res, `Gateway transaction '${txnRef}' is not settled (${inquiry.response_code || "pending"})`, 402);
                    }
                    verifiedViaProvider = true;
                    providerRaw = inquiry.raw;
                } else {
                    return error(res, "gateway_signature is required in production payment mode", 400);
                }
            } else if (gateway_signature && String(gatewayConfig.integrity_salt || "").trim()) {
                const validSig = verifyGatewaySignature({
                    gateway: normalizedGateway,
                    amount: depositAmount,
                    txnRef,
                    userId: req.user.id,
                    integritySalt: gatewayConfig.integrity_salt,
                    providedSignature: gateway_signature
                });
                if (!validSig) {
                    return error(res, "Invalid payment gateway signature", 403);
                }
            }

            const userType = req.user.primary_role === "driver" ? "driver" : "passenger";
            const client = await db.pool.connect();
            let result;
            try {
                await client.query("BEGIN");

                const existing = await GatewayModel.lockByTxnRef(normalizedGateway, txnRef, client);
                if (existing && existing.status === "completed") {
                    await client.query("ROLLBACK");
                    return error(res, "This gateway transaction reference has already been processed", 409);
                }
                if (existing && String(existing.user_id) !== String(req.user.id)) {
                    await client.query("ROLLBACK");
                    return error(res, "This gateway transaction reference belongs to another account", 403);
                }

                const settled = await settleTopupInTx({
                    client,
                    paymentLog: existing,
                    gateway: normalizedGateway,
                    depositAmount,
                    userId: req.user.id,
                    userType,
                    gatewayTxnRef: txnRef,
                    rawResponse: {
                        mode: isSandbox ? "sandbox" : "live",
                        store_id: gatewayConfig.store_id,
                        verified_signature: Boolean(gateway_signature),
                        verified_via_provider: verifiedViaProvider,
                        ...(providerRaw && { provider: providerRaw })
                    }
                });
                result = settled.walletResult;

                await client.query("COMMIT");
            } catch (txErr) {
                await client.query("ROLLBACK");
                throw txErr;
            } finally {
                client.release();
            }

            return success(res, `Successfully deposited Rs ${depositAmount} into your wallet!`, {
                balance_before: result.balance_before,
                balance_after: result.balance_after,
                transaction: result.transaction
            }, 201);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // POST /api/v1/wallet/topup/initiate
    async initiateTopup(req, res) {
        const client = await db.pool.connect();
        try {
            const settings = await SettingsModel.requireFinancialSettings();
            const minDeposit = Number(settings.min_deposit_amount);
            if (!Number.isFinite(minDeposit) || minDeposit <= 0) {
                return error(res, "Minimum deposit amount is not configured in Dashboard Settings", 503);
            }

            const { amount, gateway, mobile_number, gateway_txn_ref, callback_url } = req.body || {};
            const normalizedGateway = String(gateway || "").trim().toLowerCase();
            if (!TOPUP_GATEWAYS.has(normalizedGateway)) {
                return error(res, "Wallet top-up is only supported via 'easypaisa' or 'jazzcash'", 400);
            }

            const gatewayConfig = await GatewayModel.getGatewayConfig(normalizedGateway);
            if (!gatewayConfig || !String(gatewayConfig.store_id || "").trim()) {
                return error(res, `Payment gateway '${normalizedGateway}' is not enabled or configured in Dashboard Settings`, 503);
            }

            const depositAmount = Number(amount);
            if (!Number.isFinite(depositAmount) || depositAmount < minDeposit) {
                return error(res, `Minimum deposit amount is Rs ${minDeposit}`, 400);
            }

            const txnRef = String(gateway_txn_ref || "").trim()
                || `SS${Date.now()}${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
            const callbackUrl = String(callback_url || "").trim()
                || `${req.protocol}://${req.get("host")}/api/v1/wallet/topup/callback/${normalizedGateway}`;

            const initiation = await initiateTopupRequest({
                gateway: normalizedGateway,
                gatewayConfig,
                amount: depositAmount,
                txnRef,
                userId: req.user.id,
                mobileNumber: mobile_number || null,
                callbackUrl
            });

            const userType = req.user.primary_role === "driver" ? "driver" : "passenger";
            await client.query("BEGIN");

            const duplicate = await GatewayModel.lockByTxnRef(normalizedGateway, txnRef, client);
            if (duplicate) {
                await client.query("ROLLBACK");
                return error(res, "Duplicate gateway_txn_ref", 409);
            }

            const paymentLog = await GatewayModel.logPayment({
                user_id: req.user.id,
                gateway: normalizedGateway,
                amount: depositAmount,
                gateway_txn_ref: txnRef,
                status: initiation.settled ? "completed" : "pending",
                raw_response: {
                    mode: initiation.mode,
                    endpoint: initiation.endpoint,
                    provider_response: initiation.provider_response
                }
            }, client);

            let walletResult = null;
            if (initiation.settled) {
                walletResult = await WalletModel.modifyBalance({
                    userId: req.user.id,
                    user_type: userType,
                    amount: depositAmount,
                    txn_type: "credit",
                    category: "deposit",
                    reference_id: paymentLog.id,
                    description: `Digital wallet deposit via ${normalizedGateway.toUpperCase()}`,
                    client
                });
            }

            await client.query("COMMIT");
            return success(res, initiation.settled ? "Top-up initiated and settled" : "Top-up session initiated", {
                payment_id: paymentLog.id,
                txn_ref: txnRef,
                gateway: normalizedGateway,
                amount: depositAmount,
                status: paymentLog.status,
                mode: initiation.mode,
                endpoint: initiation.endpoint,
                checkout_payload: initiation.checkout_payload,
                ...(walletResult && {
                    balance_before: walletResult.balance_before,
                    balance_after: walletResult.balance_after,
                    transaction: walletResult.transaction
                })
            }, 201);
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            return error(res, err.message, err.statusCode || 500);
        } finally {
            client.release();
        }
    },

    // GET /api/v1/wallet/topup/:txnRef/status
    async inquireTopupStatus(req, res) {
        const client = await db.pool.connect();
        try {
            const txnRef = String(req.params.txnRef || "").trim();
            if (!txnRef) return error(res, "txnRef is required", 400);

            const existing = await GatewayModel.findByTxnRefOnly(txnRef);
            if (!existing) return error(res, "Transaction not found", 404);
            if (String(existing.user_id) !== String(req.user.id)) {
                return error(res, "Access denied to this transaction", 403);
            }

            if (existing.status === "completed") {
                return success(res, "Transaction completed", {
                    txn_ref: existing.gateway_txn_ref,
                    gateway: existing.gateway,
                    amount: Number(existing.amount),
                    status: existing.status
                });
            }

            const gatewayConfig = await GatewayModel.getGatewayConfig(existing.gateway);
            if (!gatewayConfig) return error(res, "Gateway configuration not found", 503);

            const canQueryProvider = !gatewayConfig.is_sandbox
                || Boolean(process.env.JAZZCASH_API_BASE_URL)
                || Boolean(process.env.EASYPAISA_API_BASE_URL);

            if (!canQueryProvider) {
                return success(res, "Transaction inquiry retrieved (sandbox local state)", {
                    txn_ref: existing.gateway_txn_ref,
                    gateway: existing.gateway,
                    amount: Number(existing.amount),
                    status: existing.status
                });
            }

            const inquiry = await inquireTopupTransaction({
                gateway: existing.gateway,
                gatewayConfig,
                txnRef
            });

            await client.query("BEGIN");
            const locked = await GatewayModel.lockById(existing.id, client);
            if (!locked) {
                await client.query("ROLLBACK");
                return error(res, "Transaction not found", 404);
            }

            if (locked.status === "completed") {
                await client.query("COMMIT");
                return success(res, "Transaction completed", {
                    txn_ref: locked.gateway_txn_ref,
                    gateway: locked.gateway,
                    amount: Number(locked.amount),
                    status: locked.status,
                    inquiry
                });
            }

            let finalStatus = locked.status;
            let walletResult = null;
            if (inquiry.settled) {
                const userType = req.user.primary_role === "driver" ? "driver" : "passenger";
                const settled = await settleTopupInTx({
                    client,
                    paymentLog: locked,
                    gateway: locked.gateway,
                    depositAmount: Number(locked.amount),
                    userId: locked.user_id,
                    userType,
                    gatewayTxnRef: locked.gateway_txn_ref,
                    rawResponse: { ...(locked.raw_gateway_response || {}), inquiry: inquiry.raw }
                });
                finalStatus = settled.paymentLog.status;
                walletResult = settled.walletResult;
            } else if (inquiry.failed) {
                const updated = await GatewayModel.updatePaymentStatus(
                    locked.id,
                    "failed",
                    locked.gateway_txn_ref,
                    { ...(locked.raw_gateway_response || {}), inquiry: inquiry.raw },
                    client
                );
                finalStatus = updated.status;
            }

            await client.query("COMMIT");
            return success(res, `Transaction status: ${finalStatus}`, {
                txn_ref: locked.gateway_txn_ref,
                gateway: locked.gateway,
                amount: Number(locked.amount),
                status: finalStatus,
                inquiry,
                ...(walletResult && {
                    balance_before: walletResult.balance_before,
                    balance_after: walletResult.balance_after,
                    transaction: walletResult.transaction
                })
            });
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            return error(res, err.message, err.statusCode || 500);
        } finally {
            client.release();
        }
    },

    // POST /api/v1/wallet/topup/callback/:gateway
    async handleGatewayCallback(req, res) {
        const client = await db.pool.connect();
        try {
            const normalizedGateway = String(req.params.gateway || "").trim().toLowerCase();
            if (!TOPUP_GATEWAYS.has(normalizedGateway)) {
                return error(res, "Unsupported gateway callback", 400);
            }

            const payload = req.body || {};
            const txnRef = String(
                payload.pp_TxnRefNo || payload.orderId || payload.gateway_txn_ref || ""
            ).trim();
            if (!txnRef) return error(res, "Transaction reference missing in callback payload", 400);

            const gatewayConfig = await GatewayModel.getGatewayConfig(normalizedGateway);
            if (!gatewayConfig) {
                return error(res, `Gateway '${normalizedGateway}' is not active`, 503);
            }

            const isSandbox = Boolean(gatewayConfig.is_sandbox);
            if (!isSandbox && !String(gatewayConfig.integrity_salt || "").trim()) {
                return error(res, "Gateway integrity_salt missing for production callback verification", 503);
            }

            if (String(gatewayConfig.integrity_salt || "").trim()) {
                if (!verifyCallbackSignature(normalizedGateway, payload, gatewayConfig)) {
                    return error(res, "Invalid gateway callback signature", 403);
                }
            }

            const jcCode = String(payload.pp_ResponseCode || "");
            const epCode = String(payload.responseCode || "");
            const epStatus = String(payload.transactionStatus || payload.status || "").toUpperCase();
            const isSettled = normalizedGateway === "jazzcash"
                ? jcCode === "000"
                : epCode === "0000" || ["PAID", "COMPLETED", "SUCCESS"].includes(epStatus);

            await client.query("BEGIN");
            const locked = await GatewayModel.lockByTxnRef(normalizedGateway, txnRef, client);
            if (!locked) {
                await client.query("ROLLBACK");
                return error(res, "Payment transaction not found for callback reference", 404);
            }

            if (locked.status === "completed") {
                await client.query("COMMIT");
                return success(res, "Callback already processed", {
                    txn_ref: txnRef,
                    gateway: normalizedGateway,
                    status: "completed",
                    already_processed: true
                });
            }

            if (!isSettled) {
                await GatewayModel.updatePaymentStatus(
                    locked.id,
                    "failed",
                    txnRef,
                    { ...(locked.raw_gateway_response || {}), callback: payload },
                    client
                );
                await client.query("COMMIT");
                return success(res, "Payment marked failed via gateway callback", {
                    txn_ref: txnRef,
                    gateway: normalizedGateway,
                    status: "failed"
                });
            }

            const walletRes = await client.query("SELECT user_type FROM wallets WHERE user_id = $1", [locked.user_id]);
            const userType = walletRes.rows[0]?.user_type || "passenger";

            const settled = await settleTopupInTx({
                client,
                paymentLog: locked,
                gateway: normalizedGateway,
                depositAmount: Number(locked.amount),
                userId: locked.user_id,
                userType,
                gatewayTxnRef: txnRef,
                rawResponse: { ...(locked.raw_gateway_response || {}), callback: payload }
            });

            await client.query("COMMIT");
            return success(res, "Wallet credited via gateway callback", {
                txn_ref: txnRef,
                gateway: normalizedGateway,
                status: settled.paymentLog.status,
                balance_before: settled.walletResult.balance_before,
                balance_after: settled.walletResult.balance_after,
                transaction: settled.walletResult.transaction
            });
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            return error(res, err.message, err.statusCode || 500);
        } finally {
            client.release();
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
