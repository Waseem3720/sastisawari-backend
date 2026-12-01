const express = require("express");
const router = express.Router();
const db = require("../config/db");
const { adminAuthMiddleware, authMiddleware } = require("../middleware/auth.middleware");
const { success, error } = require("../utils/response");
const { randomUUID } = require("crypto");

const GENERIC = ["banners", "onboarding", "email-templates"];

(async () => {
    try {
        await db.query(`CREATE TABLE IF NOT EXISTS dashboard_resources (
            id UUID PRIMARY KEY,
            resource_type VARCHAR(80) NOT NULL,
            data JSONB NOT NULL,
            created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        )`);
        await db.query("CREATE INDEX IF NOT EXISTS idx_dashboard_resources_type ON dashboard_resources(resource_type)");
        await db.query(`CREATE TABLE IF NOT EXISTS telephony_settings (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            virtual_proxy_phone VARCHAR(30) NOT NULL,
            updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        )`);
        await db.query(`CREATE TABLE IF NOT EXISTS fcm_settings (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            sender_key VARCHAR(255),
            web_key VARCHAR(255),
            json_file_name VARCHAR(255),
            service_account_json JSONB NOT NULL,
            updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        )`);
        await db.query(`CREATE TABLE IF NOT EXISTS device_tokens (
            user_id UUID PRIMARY KEY,
            role VARCHAR(20) NOT NULL,
            fcm_token TEXT NOT NULL,
            platform VARCHAR(20),
            updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        )`);
    } catch (err) {
        console.error("Dashboard tables init failed:", err.message);
    }
})();

async function listResource(type) {
    const res = await db.query(
        "SELECT data FROM dashboard_resources WHERE resource_type = $1 ORDER BY created_at ASC",
        [type]
    );
    return res.rows.map((row) => row.data);
}

async function createResource(type, data) {
    const item = { ...data, id: data.id || randomUUID() };
    await db.query(
        "INSERT INTO dashboard_resources (id, resource_type, data) VALUES ($1, $2, $3)",
        [item.id, type, item]
    );
    return item;
}

async function updateResource(type, id, data) {
    const res = await db.query(
        `UPDATE dashboard_resources SET data = data || $3::jsonb
         WHERE resource_type = $1 AND id = $2 RETURNING data`,
        [type, id, data]
    );
    return res.rows[0] ? res.rows[0].data : null;
}

async function deleteResource(type, id) {
    const res = await db.query(
        "DELETE FROM dashboard_resources WHERE resource_type = $1 AND id = $2 RETURNING id",
        [type, id]
    );
    return Boolean(res.rows[0]);
}

GENERIC.forEach((type) => {
    router.get(`/admin/${type}`, adminAuthMiddleware, async (req, res) => {
        try {
            return success(res, "Records retrieved", await listResource(type));
        } catch (err) {
            return error(res, err.message, 500);
        }
    });
    router.post(`/admin/${type}`, adminAuthMiddleware, async (req, res) => {
        try {
            return success(res, "Record created", await createResource(type, req.body || {}), 201);
        } catch (err) {
            return error(res, err.message, 500);
        }
    });
    router.put(`/admin/${type}/:id`, adminAuthMiddleware, async (req, res) => {
        try {
            const updated = await updateResource(type, req.params.id, req.body || {});
            if (!updated) return error(res, "Record not found", 404);
            return success(res, "Record updated", updated);
        } catch (err) {
            return error(res, err.message, 500);
        }
    });
    router.delete(`/admin/${type}/:id`, adminAuthMiddleware, async (req, res) => {
        try {
            if (!(await deleteResource(type, req.params.id))) return error(res, "Record not found", 404);
            return success(res, "Record deleted");
        } catch (err) {
            return error(res, err.message, 500);
        }
    });
});

// Collection edit PUT /admin/sos/alerts/:id — status enum mein map karke update.
const SOS_STATUS = { Pending: "pending", "In Progress": "in_progress", Resolved: "resolved", Cancelled: "cancelled" };
router.put("/admin/sos/alerts/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const raw = (req.body || {}).status;
        const status = SOS_STATUS[raw] || String(raw || "").toLowerCase().replace(/\s+/g, "_");
        if (!status) return error(res, "Status is required", 400);
        const result = await db.query("UPDATE sos_alerts SET status = $2 WHERE id = $1 RETURNING *", [req.params.id, status]);
        if (!result.rows[0]) return error(res, "Alert not found", 404);
        return success(res, "SOS alert updated", { ...result.rows[0], status: String(result.rows[0].status || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) });
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// Collection delete DELETE /admin/notifications/push/:id
router.delete("/admin/notifications/push/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query("DELETE FROM push_campaigns WHERE id = $1 RETURNING id", [req.params.id]);
        if (!result.rows[0]) return error(res, "Campaign not found", 404);
        return success(res, "Campaign deleted");
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// GET /api/v1/admin/sos/calls (SOS alert call log)
router.get("/admin/sos/calls", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query(
            `SELECT id, booking_id, caller_user_id, caller_role, sos_type, latitude, longitude,
                    status, created_at
             FROM sos_alerts ORDER BY created_at DESC LIMIT 50`
        );
        const calls = result.rows.map((row) => ({
            id: row.id,
            bookingId: row.booking_id,
            caller: row.caller_role,
            callerRole: row.caller_role,
            type: row.sos_type,
            latitude: row.latitude,
            longitude: row.longitude,
            status: row.status,
            time: row.created_at
        }));
        return success(res, "SOS calls retrieved", calls);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// GET /api/v1/admin/notifications/push (broadcast history)
router.get("/admin/notifications/push", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query("SELECT * FROM push_campaigns ORDER BY created_at DESC LIMIT 100");
        const mapped = result.rows.map((row) => ({
            ...row,
            type: row.target_audience === "customer" ? "Customer" : row.target_audience === "driver" ? "Driver" : "All"
        }));
        return success(res, "Push campaigns retrieved", mapped);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// GET /api/v1/admin/settings/fcm — FCM notification credentials (without exposing private_key)
router.get("/admin/settings/fcm", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query(
            `SELECT sender_key, web_key, json_file_name,
                    (service_account_json IS NOT NULL) AS has_service_account,
                    service_account_json->>'project_id' AS project_id,
                    updated_at
             FROM fcm_settings ORDER BY updated_at DESC LIMIT 1`
        );
        return success(
            res,
            "FCM settings retrieved",
            result.rows[0] || { sender_key: "", web_key: "", json_file_name: "", has_service_account: false, project_id: "" }
        );
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// PUT /api/v1/admin/settings/fcm — save FCM credentials & service account JSON from Dashboard
router.put("/admin/settings/fcm", adminAuthMiddleware, async (req, res) => {
    try {
        const body = req.body || {};
        const senderKey = String(body.sender_key || "").trim();
        const webKey = String(body.web_key || "").trim();
        const jsonFileName = String(body.json_file_name || "").trim();
        let serviceAccount = body.service_account_json;

        if (typeof serviceAccount === "string" && serviceAccount.trim()) {
            try {
                serviceAccount = JSON.parse(serviceAccount);
            } catch {
                return error(res, "Uploaded file is not valid JSON", 400);
            }
        }

        const existing = await db.query("SELECT id, service_account_json FROM fcm_settings LIMIT 1");

        if (serviceAccount) {
            if (!serviceAccount.project_id || !serviceAccount.client_email || !serviceAccount.private_key) {
                return error(res, "Service account JSON must include project_id, client_email, and private_key", 400);
            }
        } else if (!existing.rows[0]) {
            return error(res, "Firebase service account JSON file is required", 400);
        }

        let result;
        if (existing.rows[0]) {
            result = await db.query(
                `UPDATE fcm_settings
                 SET sender_key = $2,
                     web_key = $3,
                     json_file_name = COALESCE(NULLIF($4, ''), json_file_name),
                     service_account_json = COALESCE($5::jsonb, service_account_json),
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                 RETURNING sender_key, web_key, json_file_name, TRUE AS has_service_account, service_account_json->>'project_id' AS project_id, updated_at`,
                [existing.rows[0].id, senderKey || null, webKey || null, jsonFileName, serviceAccount ? JSON.stringify(serviceAccount) : null]
            );
        } else {
            result = await db.query(
                `INSERT INTO fcm_settings (sender_key, web_key, json_file_name, service_account_json)
                 VALUES ($1, $2, $3, $4::jsonb)
                 RETURNING sender_key, web_key, json_file_name, TRUE AS has_service_account, service_account_json->>'project_id' AS project_id, updated_at`,
                [senderKey || null, webKey || null, jsonFileName || null, JSON.stringify(serviceAccount)]
            );
        }

        return success(res, "FCM settings saved", result.rows[0]);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// GET /api/v1/admin/settings/telephony — masked calling DID proxy config
router.get("/admin/settings/telephony", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query(
            "SELECT virtual_proxy_phone, updated_at FROM telephony_settings ORDER BY updated_at DESC LIMIT 1"
        );
        return success(res, "Telephony settings retrieved", result.rows[0] || { virtual_proxy_phone: "" });
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// PUT /api/v1/admin/settings/telephony
router.put("/admin/settings/telephony", adminAuthMiddleware, async (req, res) => {
    try {
        const proxyPhone = String((req.body || {}).virtual_proxy_phone || "").trim();
        if (!proxyPhone) {
            await db.query("DELETE FROM telephony_settings");
            return success(res, "Telephony settings cleared", { virtual_proxy_phone: "" });
        }

        const existing = await db.query("SELECT id FROM telephony_settings LIMIT 1");
        let result;
        if (existing.rows[0]) {
            result = await db.query(
                `UPDATE telephony_settings
                 SET virtual_proxy_phone = $2, updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                 RETURNING virtual_proxy_phone, updated_at`,
                [existing.rows[0].id, proxyPhone]
            );
        } else {
            result = await db.query(
                `INSERT INTO telephony_settings (virtual_proxy_phone)
                 VALUES ($1)
                 RETURNING virtual_proxy_phone, updated_at`,
                [proxyPhone]
            );
        }

        return success(res, "Telephony settings saved", result.rows[0]);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// POST /api/v1/notifications/register-token — app device registers FCM token
router.post("/notifications/register-token", authMiddleware, async (req, res) => {
    try {
        const fcmToken = String((req.body || {}).fcm_token || "").trim();
        const platform = String((req.body || {}).platform || "").trim();
        if (!fcmToken) {
            return error(res, "fcm_token is required", 400);
        }
        const role = req.user.primary_role === "driver" ? "driver" : "passenger";
        await db.query(
            `INSERT INTO device_tokens (user_id, role, fcm_token, platform, updated_at)
             VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
             ON CONFLICT (user_id) DO UPDATE SET
                role = EXCLUDED.role,
                fcm_token = EXCLUDED.fcm_token,
                platform = COALESCE(NULLIF(EXCLUDED.platform, ''), device_tokens.platform),
                updated_at = CURRENT_TIMESTAMP`,
            [req.user.id, role, fcmToken, platform || null]
        );
        return success(res, "FCM device token registered");
    } catch (err) {
        return error(res, err.message, 500);
    }
});

module.exports = router;
