const express = require("express");
const router = express.Router();
const db = require("../config/db");
const PayoutController = require("../controllers/payout.controller");
const AdminPaymentController = require("../controllers/admin.controller");
const SubscriptionModel = require("../models/subscription.model");
const GatewayModel = require("../models/gateway.model");
const { inquireTopupTransaction } = require("../utils/pkGateways");
const { encryptSecret, isMaskedPlaceholder } = require("../utils/secretCrypto");
const { adminAuthMiddleware } = require("../middleware/auth.middleware");
const { success, error } = require("../utils/response");

(async () => {
    try {
        await db.query("ALTER TABLE payment_gateway_configs ALTER COLUMN password_hash TYPE TEXT");
        await db.query("ALTER TABLE payment_gateway_configs ALTER COLUMN integrity_salt TYPE TEXT");
        await db.query("ALTER TABLE payment_gateway_configs ADD COLUMN IF NOT EXISTS disbursement_url VARCHAR(500)");
        await db.query("ALTER TABLE payment_gateway_configs ADD COLUMN IF NOT EXISTS last_tested_at TIMESTAMPTZ");
        await db.query("ALTER TABLE payment_gateway_configs ADD COLUMN IF NOT EXISTS last_test_status VARCHAR(30)");
        await db.query("ALTER TABLE payment_gateway_configs ADD COLUMN IF NOT EXISTS last_test_error TEXT");
        await db.query(`CREATE TABLE IF NOT EXISTS ride_subscription_usages (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            ride_id UUID UNIQUE NOT NULL,
            subscription_id UUID NOT NULL REFERENCES driver_subscriptions(id) ON DELETE RESTRICT,
            driver_user_id UUID NOT NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        )`);
        await db.query("CREATE INDEX IF NOT EXISTS idx_ride_sub_usages_sub ON ride_subscription_usages(subscription_id)");
        await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_txns_unique_commission_ride
            ON wallet_transactions(reference_id, category)
            WHERE reference_id IS NOT NULL AND category = 'commission_deduction'`);
        await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_loyalty_txns_unique_ride_earn
            ON loyalty_transactions(customer_user_id, category, reference_id)
            WHERE reference_id IS NOT NULL AND category = 'ride_earn'`);
    } catch {
        // Ignore startup migration if schema not initialized yet
    }
})();

// PUT alias — dashboard frontend payout status PUT bhejta hai.
router.put("/admin/payout-requests/:id/status", adminAuthMiddleware, PayoutController.adminProcessPayout);
router.post("/admin/payout-requests/:id/reconcile", adminAuthMiddleware, PayoutController.adminReconcilePayout);

const PLAN_UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Subscription plans CRUD (GET/PUT/DELETE; POST pehle se admin.routes mein hai)
router.get("/admin/subscriptions/plans", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query("SELECT * FROM subscription_plans ORDER BY created_at DESC");
        return success(res, "Subscription plans retrieved", result.rows);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.put("/admin/subscriptions/plans/:id", adminAuthMiddleware, async (req, res) => {
    try {
        if (!PLAN_UUID_REGEX.test(String(req.params.id || "").trim())) {
            return error(res, "Valid plan ID UUID is required", 400);
        }
        const payload = req.body || {};
        const allowed = ["name", "description", "price_pkr", "duration_days", "duration_hours", "max_bookings", "plan_type", "is_active"];
        const keys = Object.keys(payload).filter((key) => allowed.includes(key));
        if (!keys.length) return error(res, "No valid fields provided", 400);

        const existing = await SubscriptionModel.getPlanById(req.params.id);
        if (!existing) return error(res, "Plan not found", 404);

        const normalized = AdminPaymentController.validateSubscriptionPlanPayload(payload, existing);
        const updateFields = {};
        for (const key of keys) {
            updateFields[key] = normalized[key];
        }
        if (keys.includes("duration_days") || keys.includes("duration_hours")) {
            updateFields.duration_days = normalized.duration_days;
            updateFields.duration_hours = normalized.duration_hours;
        }

        const updated = await SubscriptionModel.updatePlan(req.params.id, updateFields);
        return success(res, "Subscription plan updated", updated);
    } catch (err) {
        return error(res, err.message, err.statusCode || 500);
    }
});

router.delete("/admin/subscriptions/plans/:id", adminAuthMiddleware, async (req, res) => {
    try {
        if (!PLAN_UUID_REGEX.test(String(req.params.id || "").trim())) {
            return error(res, "Valid plan ID UUID is required", 400);
        }
        const result = await db.query("DELETE FROM subscription_plans WHERE id = $1 RETURNING id", [req.params.id]);
        if (!result.rows[0]) return error(res, "Plan not found", 404);
        return success(res, "Subscription plan deleted");
    } catch (err) {
        if (err && err.code === "23503") {
            return error(res, "Cannot delete plan because drivers have subscriptions for it. Disable it instead.", 409);
        }
        return error(res, err.message, 500);
    }
});

// GET /api/v1/admin/settings/gateways — EasyPaisa / JazzCash / Cash / Wallet configs.
const GATEWAY_ENUM = ["easypaisa", "jazzcash", "cash", "wallet"];
const GATEWAY_FIELDS = { easypaisa: "store_id", jazzcash: "store_id" };

router.get("/admin/settings/gateways", adminAuthMiddleware, async (req, res) => {
    try {
        for (const gateway of GATEWAY_ENUM) {
            await db.query(
                "INSERT INTO payment_gateway_configs (gateway) VALUES ($1) ON CONFLICT (gateway) DO NOTHING",
                [gateway]
            );
        }
        const result = await db.query(
            `SELECT gateway, store_id, username, account_number, disbursement_url,
                    is_active, is_sandbox,
                    (password_hash IS NOT NULL AND password_hash <> '') AS has_password,
                    (integrity_salt IS NOT NULL AND integrity_salt <> '') AS has_integrity_salt,
                    last_tested_at, last_test_status, last_test_error, updated_at
             FROM payment_gateway_configs ORDER BY gateway ASC`
        );
        return success(res, "Payment gateway configs retrieved", result.rows);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// PUT /api/v1/admin/settings/gateways/:gateway — encrypted credentials + status save.
router.put("/admin/settings/gateways/:gateway", adminAuthMiddleware, async (req, res) => {
    try {
        const gateway = String(req.params.gateway || "").toLowerCase();
        if (!GATEWAY_ENUM.includes(gateway)) return error(res, "Unknown payment gateway", 400);

        const body = req.body || {};
        const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
        const toBool = (value) => value === true || value === "true" || value === "Active" || value === "Yes";

        const nextPassword = has("password") && !isMaskedPlaceholder(body.password)
            ? encryptSecret(String(body.password).trim())
            : null;
        const nextSalt = has("integrity_salt") && !isMaskedPlaceholder(body.integrity_salt)
            ? encryptSecret(String(body.integrity_salt).trim())
            : null;

        const result = await db.query(
            `INSERT INTO payment_gateway_configs
                (gateway, store_id, username, password_hash, integrity_salt, account_number, disbursement_url, is_active, is_sandbox, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP)
             ON CONFLICT (gateway) DO UPDATE SET
                store_id = COALESCE(EXCLUDED.store_id, payment_gateway_configs.store_id),
                username = COALESCE(EXCLUDED.username, payment_gateway_configs.username),
                password_hash = COALESCE(EXCLUDED.password_hash, payment_gateway_configs.password_hash),
                integrity_salt = COALESCE(EXCLUDED.integrity_salt, payment_gateway_configs.integrity_salt),
                account_number = COALESCE(EXCLUDED.account_number, payment_gateway_configs.account_number),
                disbursement_url = COALESCE(EXCLUDED.disbursement_url, payment_gateway_configs.disbursement_url),
                is_active = EXCLUDED.is_active,
                is_sandbox = EXCLUDED.is_sandbox,
                updated_at = CURRENT_TIMESTAMP
             RETURNING gateway, store_id, username, account_number, disbursement_url,
                       is_active, is_sandbox,
                       (password_hash IS NOT NULL AND password_hash <> '') AS has_password,
                       (integrity_salt IS NOT NULL AND integrity_salt <> '') AS has_integrity_salt,
                       last_tested_at, last_test_status, last_test_error, updated_at`,
            [
                gateway,
                has("store_id") || has("merchant_id") ? (body.store_id ?? body.merchant_id) : null,
                has("username") ? body.username : null,
                nextPassword,
                nextSalt,
                has("account_number") ? body.account_number : null,
                has("disbursement_url") ? (body.disbursement_url || null) : null,
                has("is_active") ? toBool(body.is_active) : true,
                has("is_sandbox") ? toBool(body.is_sandbox) : true
            ]
        );
        return success(res, "Payment gateway config saved", result.rows[0]);
    } catch (err) {
        return error(res, err.message, err.statusCode || 500);
    }
});

// POST /api/v1/admin/settings/gateways/:gateway/test — verify real EasyPaisa/JazzCash merchant API reachability
router.post("/admin/settings/gateways/:gateway/test", adminAuthMiddleware, async (req, res) => {
    const gateway = String(req.params.gateway || "").toLowerCase();
    if (!["easypaisa", "jazzcash"].includes(gateway)) {
        return error(res, "Connection testing is only applicable to external gateways ('easypaisa' or 'jazzcash')", 400);
    }

    try {
        const stored = await GatewayModel.getGatewayConfigRaw(gateway);
        const body = req.body || {};
        const effectiveConfig = {
            ...(stored || { gateway, is_active: true, is_sandbox: true }),
            store_id: (body.store_id ?? body.merchant_id ?? stored?.store_id ?? "").trim(),
            username: (body.username ?? stored?.username ?? "").trim(),
            password_hash: !isMaskedPlaceholder(body.password)
                ? String(body.password).trim()
                : String(stored?.password_hash || "").trim(),
            integrity_salt: !isMaskedPlaceholder(body.integrity_salt)
                ? String(body.integrity_salt).trim()
                : String(stored?.integrity_salt || "").trim(),
            account_number: (body.account_number ?? stored?.account_number ?? "").trim(),
            is_sandbox: body.is_sandbox !== undefined
                ? (body.is_sandbox === true || body.is_sandbox === "true" || body.is_sandbox === "Active")
                : Boolean(stored?.is_sandbox)
        };

        if (!effectiveConfig.store_id) {
            return error(res, `${gateway.toUpperCase()} Store/Merchant ID is required to test connectivity`, 400);
        }

        const probeRef = `PROBE-${Date.now()}`;
        const inquiry = await inquireTopupTransaction({
            gateway,
            gatewayConfig: effectiveConfig,
            txnRef: probeRef
        });

        await db.query(
            `UPDATE payment_gateway_configs
             SET last_tested_at = CURRENT_TIMESTAMP, last_test_status = 'connected', last_test_error = NULL
             WHERE gateway = $1`,
            [gateway]
        );

        return success(res, `${gateway.toUpperCase()} merchant endpoint reachable`, {
            gateway,
            mode: effectiveConfig.is_sandbox ? "sandbox" : "live",
            response_code: inquiry.response_code || "OK",
            last_test_status: "connected",
            last_tested_at: new Date().toISOString()
        });
    } catch (err) {
        await db.query(
            `UPDATE payment_gateway_configs
             SET last_tested_at = CURRENT_TIMESTAMP, last_test_status = 'failed', last_test_error = $2
             WHERE gateway = $1`,
            [gateway, err.message]
        ).catch(() => {});
        return error(res, `${gateway.toUpperCase()} connection test failed: ${err.message}`, err.statusCode || 502);
    }
});

module.exports = router;
