const express = require("express");
const db = require("../config/db");
const { verifyInternalServiceToken } = require("../utils/jwt");
const { loadDecryptedSetting } = require("../utils/providerSettings");
const { success, error } = require("../utils/response");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const router = express.Router();

function requireInternalService(req, res, next) {
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : authHeader;
    if (!token) return error(res, "Internal authorization token required", 401);
    try {
        req.internalService = verifyInternalServiceToken(token);
        return next();
    } catch {
        return error(res, "Invalid internal service token", 401);
    }
}

router.get("/internal/users/:id/sos-dispatch-context", requireInternalService, async (req, res) => {
    try {
        const userId = String(req.params.id || "").trim().toLowerCase();
        if (!UUID_REGEX.test(userId)) {
            return error(res, "Valid user ID UUID is required", 400);
        }

        const userRes = await db.query(
            "SELECT id, full_name, phone_number FROM users WHERE id = $1 LIMIT 1",
            [userId]
        );
        if (!userRes.rows[0]) {
            return error(res, "User not found", 404);
        }

        const contactsRes = await db.query(
            `SELECT id, contact_name, phone_number, relationship, auto_share_sos
             FROM emergency_contacts
             WHERE user_id = $1 AND auto_share_sos = TRUE
             ORDER BY created_at ASC`,
            [userId]
        );

        const wa = await loadDecryptedSetting("sasti-sawari-whatsapp-otp");

        return success(res, "SOS dispatch context retrieved", {
            user: userRes.rows[0],
            emergency_contacts: contactsRes.rows,
            whatsapp_settings: wa && wa.enabled ? {
                enabled: true,
                accessToken: wa.accessToken || "",
                phoneNumberId: wa.phoneNumberId || "",
                businessAccountId: wa.businessAccountId || "",
                graphVersion: wa.graphVersion || "v19.0"
            } : null
        });
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// GET /internal/settings/map — active decrypted Map provider credentials for Location Service
router.get("/internal/settings/map", requireInternalService, async (req, res) => {
    try {
        const mapCfg = await loadDecryptedSetting("sasti-sawari-map-settings");
        return success(res, "Map settings retrieved", mapCfg || {});
    } catch (err) {
        return error(res, err.message, err.statusCode || 500);
    }
});

module.exports = router;
