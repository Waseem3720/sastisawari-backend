const express = require("express");
const router = express.Router();
const db = require("../config/db");
const PayoutController = require("../controllers/payout.controller");
const { adminAuthMiddleware } = require("../middleware/auth.middleware");
const { success, error } = require("../utils/response");

// PUT alias — dashboard frontend payout status PUT bhejta hai.
router.put("/admin/payout-requests/:id/status", adminAuthMiddleware, PayoutController.adminProcessPayout);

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
        const payload = req.body || {};
        const allowed = ["name", "description", "price_pkr", "duration_days", "duration_hours", "max_bookings", "plan_type", "is_active"];
        const keys = Object.keys(payload).filter((key) => allowed.includes(key));
        if (!keys.length) return error(res, "No valid fields provided", 400);

        const sets = keys.map((key, index) => `${key} = $${index + 1}`).join(", ");
        const values = keys.map((key) => payload[key]);
        values.push(req.params.id);
        const result = await db.query(
            `UPDATE subscription_plans SET ${sets} WHERE id = $${values.length} RETURNING *`,
            values
        );
        if (!result.rows[0]) return error(res, "Plan not found", 404);
        return success(res, "Subscription plan updated", result.rows[0]);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.delete("/admin/subscriptions/plans/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query("DELETE FROM subscription_plans WHERE id = $1 RETURNING id", [req.params.id]);
        if (!result.rows[0]) return error(res, "Plan not found", 404);
        return success(res, "Subscription plan deleted");
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// GET /api/v1/admin/settings/gateways — EasyPaisa / JazzCash / Cash / Wallet configs.
const GATEWAY_ENUM = ["easypaisa", "jazzcash", "cash", "wallet"];
const GATEWAY_FIELDS = { easypaisa: "store_id", jazzcash: "store_id" };

router.get("/admin/settings/gateways", adminAuthMiddleware, async (req, res) => {
    try {
        // Missing rows create kar do taake dashboard har gateway dikha sake.
        for (const gateway of GATEWAY_ENUM) {
            await db.query(
                "INSERT INTO payment_gateway_configs (gateway) VALUES ($1) ON CONFLICT (gateway) DO NOTHING",
                [gateway]
            );
        }
        const result = await db.query(
            `SELECT gateway, store_id, username, account_number, integrity_salt,
                    is_active, is_sandbox, (password_hash IS NOT NULL) AS has_password, updated_at
             FROM payment_gateway_configs ORDER BY gateway ASC`
        );
        return success(res, "Payment gateway configs retrieved", result.rows);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// PUT /api/v1/admin/settings/gateways/:gateway — credentials + status save.
router.put("/admin/settings/gateways/:gateway", adminAuthMiddleware, async (req, res) => {
    try {
        const gateway = String(req.params.gateway || "").toLowerCase();
        if (!GATEWAY_ENUM.includes(gateway)) return error(res, "Unknown payment gateway", 400);

        const body = req.body || {};
        const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
        const toBool = (value) => value === true || value === "true" || value === "Active" || value === "Yes";

        const result = await db.query(
            `INSERT INTO payment_gateway_configs
                (gateway, store_id, username, password_hash, integrity_salt, account_number, is_active, is_sandbox, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP)
             ON CONFLICT (gateway) DO UPDATE SET
                store_id = COALESCE(EXCLUDED.store_id, payment_gateway_configs.store_id),
                username = COALESCE(EXCLUDED.username, payment_gateway_configs.username),
                password_hash = COALESCE(EXCLUDED.password_hash, payment_gateway_configs.password_hash),
                integrity_salt = COALESCE(EXCLUDED.integrity_salt, payment_gateway_configs.integrity_salt),
                account_number = COALESCE(EXCLUDED.account_number, payment_gateway_configs.account_number),
                is_active = EXCLUDED.is_active,
                is_sandbox = EXCLUDED.is_sandbox,
                updated_at = CURRENT_TIMESTAMP
             RETURNING gateway, store_id, username, account_number, integrity_salt, is_active, is_sandbox, updated_at`,
            [
                gateway,
                has("store_id") || has("merchant_id") ? (body.store_id ?? body.merchant_id) : null,
                has("username") ? body.username : null,
                has("password") && body.password ? String(body.password) : null,
                has("integrity_salt") ? body.integrity_salt : null,
                has("account_number") ? body.account_number : null,
                has("is_active") ? toBool(body.is_active) : true,
                has("is_sandbox") ? toBool(body.is_sandbox) : true
            ]
        );
        return success(res, "Payment gateway config saved", result.rows[0]);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

module.exports = router;
