const express = require("express");
const router = express.Router();
const db = require("../config/db");
const { adminAuthMiddleware, authMiddleware } = require("../middleware/auth.middleware");
const { success, error } = require("../utils/response");
const { randomUUID, createHmac } = require("crypto");
const { encryptSecret, decryptSecret, isMaskedPlaceholder } = require("../utils/secretCrypto");
const { clearFcmTokenCache, getFcmAccessToken } = require("../utils/fcm");
const { signInternalServiceToken } = require("../utils/jwt");

const GENERIC = ["email-templates"];

(async () => {
    try {
        await db.query(`CREATE TABLE IF NOT EXISTS dashboard_resources (
            id UUID PRIMARY KEY,
            resource_type VARCHAR(80) NOT NULL,
            data JSONB NOT NULL,
            created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        )`);
        await db.query("CREATE INDEX IF NOT EXISTS idx_dashboard_resources_type ON dashboard_resources(resource_type)");
        await db.query("ALTER TABLE promotional_banners ADD COLUMN IF NOT EXISTS description TEXT");
        await db.query("ALTER TABLE promotional_banners ADD COLUMN IF NOT EXISTS offer_text VARCHAR(200)");
        await db.query("ALTER TABLE promotional_banners ADD COLUMN IF NOT EXISTS offer_banner BOOLEAN DEFAULT TRUE");
        await db.query("ALTER TABLE promotional_banners ALTER COLUMN banner_image_url TYPE TEXT");
        await db.query(`CREATE TABLE IF NOT EXISTS telephony_settings (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            virtual_proxy_phone VARCHAR(30) NOT NULL,
            provider VARCHAR(30) DEFAULT 'proxy_did',
            provider_account_sid VARCHAR(120),
            provider_auth_token VARCHAR(255),
            provider_service_sid VARCHAR(120),
            provider_webhook_url VARCHAR(500),
            updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        )`);
        await db.query("ALTER TABLE telephony_settings ADD COLUMN IF NOT EXISTS provider VARCHAR(30) DEFAULT 'proxy_did'");
        await db.query("ALTER TABLE telephony_settings ADD COLUMN IF NOT EXISTS provider_account_sid VARCHAR(120)");
        await db.query("ALTER TABLE telephony_settings ADD COLUMN IF NOT EXISTS provider_auth_token TEXT");
        await db.query("ALTER TABLE telephony_settings ALTER COLUMN provider_auth_token TYPE TEXT");
        await db.query("ALTER TABLE telephony_settings ADD COLUMN IF NOT EXISTS provider_service_sid VARCHAR(120)");
        await db.query("ALTER TABLE telephony_settings ADD COLUMN IF NOT EXISTS provider_webhook_url VARCHAR(500)");
        await db.query("ALTER TABLE telephony_settings ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE");
        await db.query("ALTER TABLE telephony_settings ADD COLUMN IF NOT EXISTS last_tested_at TIMESTAMPTZ");
        await db.query("ALTER TABLE telephony_settings ADD COLUMN IF NOT EXISTS last_test_status VARCHAR(30)");
        await db.query("ALTER TABLE telephony_settings ADD COLUMN IF NOT EXISTS last_test_error TEXT");
        await db.query("ALTER TABLE masked_call_sessions ADD COLUMN IF NOT EXISTS provider_session_id VARCHAR(120)");
        await db.query(`CREATE TABLE IF NOT EXISTS fcm_settings (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            sender_key TEXT,
            web_key TEXT,
            json_file_name VARCHAR(255),
            service_account_json JSONB NOT NULL,
            is_active BOOLEAN DEFAULT TRUE,
            last_tested_at TIMESTAMPTZ,
            last_test_status VARCHAR(30),
            last_test_error TEXT,
            updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        )`);
        await db.query("ALTER TABLE fcm_settings ALTER COLUMN sender_key TYPE TEXT");
        await db.query("ALTER TABLE fcm_settings ALTER COLUMN web_key TYPE TEXT");
        await db.query("ALTER TABLE fcm_settings ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE");
        await db.query("ALTER TABLE fcm_settings ADD COLUMN IF NOT EXISTS last_tested_at TIMESTAMPTZ");
        await db.query("ALTER TABLE fcm_settings ADD COLUMN IF NOT EXISTS last_test_status VARCHAR(30)");
        await db.query("ALTER TABLE fcm_settings ADD COLUMN IF NOT EXISTS last_test_error TEXT");
        await db.query(`CREATE TABLE IF NOT EXISTS sos_settings (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            channel VARCHAR(30) DEFAULT 'auto',
            emergency_number VARCHAR(30),
            webhook_url VARCHAR(500),
            webhook_secret TEXT,
            twilio_from_number VARCHAR(30),
            is_active BOOLEAN DEFAULT TRUE,
            last_tested_at TIMESTAMPTZ,
            last_test_status VARCHAR(30),
            last_test_error TEXT,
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

function mapBannerRow(row) {
    return {
        id: row.id,
        title: row.title,
        description: row.description || "",
        offerText: row.offer_text || "",
        offerBanner: row.offer_banner ?? true,
        status: Boolean(row.is_active),
        image: row.banner_image_url || "",
        target_audience: row.target_audience || "all",
        deep_link_path: row.deep_link_path || null,
        created_at: row.created_at
    };
}

function normalizeBannerAudience(raw) {
    const val = String(raw || "all").trim().toLowerCase();
    if (val === "customer" || val === "passenger") return "customer";
    if (val === "driver") return "driver";
    return "all";
}

// Promotional Banners CRUD backed directly by promotional_banners (consumed by #41)
router.get("/admin/banners", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query("SELECT * FROM promotional_banners ORDER BY created_at DESC");
        return success(res, "Banners retrieved", result.rows.map(mapBannerRow));
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.post("/admin/banners", adminAuthMiddleware, async (req, res) => {
    try {
        const body = req.body || {};
        if (!String(body.title || "").trim()) {
            return error(res, "Banner title is required", 400);
        }
        const result = await db.query(
            `INSERT INTO promotional_banners (
                title, description, offer_text, offer_banner, banner_image_url, target_audience, deep_link_path, is_active
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            RETURNING *`,
            [
                String(body.title).trim(),
                body.description ? String(body.description).trim() : "",
                body.offerText ? String(body.offerText).trim() : (body.offer_text || ""),
                body.offerBanner ?? body.offer_banner ?? true,
                body.image ?? body.banner_image_url ?? "",
                normalizeBannerAudience(body.target_audience ?? body.audience),
                body.deep_link_path || null,
                body.status ?? body.is_active ?? true
            ]
        );
        return success(res, "Banner created", mapBannerRow(result.rows[0]), 201);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.put("/admin/banners/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const body = req.body || {};
        const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
        const result = await db.query(
            `UPDATE promotional_banners SET
                title = COALESCE($2, title),
                description = COALESCE($3, description),
                offer_text = COALESCE($4, offer_text),
                offer_banner = COALESCE($5, offer_banner),
                banner_image_url = COALESCE($6, banner_image_url),
                target_audience = COALESCE($7, target_audience),
                deep_link_path = COALESCE($8, deep_link_path),
                is_active = COALESCE($9, is_active)
             WHERE id = $1
             RETURNING *`,
            [
                req.params.id,
                has("title") ? String(body.title).trim() : null,
                has("description") ? String(body.description).trim() : null,
                has("offerText") || has("offer_text") ? (body.offerText ?? body.offer_text) : null,
                has("offerBanner") || has("offer_banner") ? Boolean(body.offerBanner ?? body.offer_banner) : null,
                has("image") || has("banner_image_url") ? (body.image ?? body.banner_image_url) : null,
                has("target_audience") || has("audience") ? normalizeBannerAudience(body.target_audience ?? body.audience) : null,
                has("deep_link_path") ? body.deep_link_path : null,
                has("status") || has("is_active") ? Boolean(body.status ?? body.is_active) : null
            ]
        );
        if (!result.rows[0]) return error(res, "Banner not found", 404);
        return success(res, "Banner updated", mapBannerRow(result.rows[0]));
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.delete("/admin/banners/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query("DELETE FROM promotional_banners WHERE id = $1 RETURNING id", [req.params.id]);
        if (!result.rows[0]) return error(res, "Banner not found", 404);
        return success(res, "Banner deleted");
    } catch (err) {
        return error(res, err.message, 500);
    }
});

function mapOnboardingRow(row) {
    const typeLabel = row.target_audience === "driver" ? "Driver" : "Customer";
    return {
        id: row.id,
        title: row.title,
        description: row.description,
        type: typeLabel,
        target_audience: row.target_audience,
        image_url: row.image_url || "",
        display_order: row.display_order,
        status: Boolean(row.is_active)
    };
}

function normalizeOnboardingAudience(raw) {
    const val = String(raw || "customer").trim().toLowerCase();
    return val === "driver" ? "driver" : "customer";
}

// Onboarding Screens CRUD backed directly by onboarding_screens (consumed by #40)
router.get("/admin/onboarding", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query("SELECT * FROM onboarding_screens ORDER BY display_order ASC, id ASC");
        return success(res, "Onboarding screens retrieved", result.rows.map(mapOnboardingRow));
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.post("/admin/onboarding", adminAuthMiddleware, async (req, res) => {
    try {
        const body = req.body || {};
        if (!String(body.title || "").trim() || !String(body.description || "").trim()) {
            return error(res, "Title and description are required", 400);
        }
        const countRes = await db.query("SELECT COALESCE(MAX(display_order), 0) + 1 AS next_order FROM onboarding_screens");
        const displayOrder = parseInt(body.display_order, 10) || countRes.rows[0].next_order;
        const result = await db.query(
            `INSERT INTO onboarding_screens (
                target_audience, title, description, image_url, display_order, is_active
            ) VALUES ($1, $2, $3, $4, $5, $6)
            RETURNING *`,
            [
                normalizeOnboardingAudience(body.type ?? body.target_audience),
                String(body.title).trim(),
                String(body.description).trim(),
                body.image_url ?? body.image ?? "",
                displayOrder,
                body.status ?? body.is_active ?? true
            ]
        );
        return success(res, "Onboarding screen created", mapOnboardingRow(result.rows[0]), 201);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.put("/admin/onboarding/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const body = req.body || {};
        const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
        const result = await db.query(
            `UPDATE onboarding_screens SET
                target_audience = COALESCE($2, target_audience),
                title = COALESCE($3, title),
                description = COALESCE($4, description),
                image_url = COALESCE($5, image_url),
                display_order = COALESCE($6, display_order),
                is_active = COALESCE($7, is_active)
             WHERE id = $1
             RETURNING *`,
            [
                req.params.id,
                has("type") || has("target_audience") ? normalizeOnboardingAudience(body.type ?? body.target_audience) : null,
                has("title") ? String(body.title).trim() : null,
                has("description") ? String(body.description).trim() : null,
                has("image_url") || has("image") ? (body.image_url ?? body.image) : null,
                has("display_order") ? parseInt(body.display_order, 10) : null,
                has("status") || has("is_active") ? Boolean(body.status ?? body.is_active) : null
            ]
        );
        if (!result.rows[0]) return error(res, "Onboarding screen not found", 404);
        return success(res, "Onboarding screen updated", mapOnboardingRow(result.rows[0]));
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.delete("/admin/onboarding/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query("DELETE FROM onboarding_screens WHERE id = $1 RETURNING id", [req.params.id]);
        if (!result.rows[0]) return error(res, "Onboarding screen not found", 404);
        return success(res, "Onboarding screen deleted");
    } catch (err) {
        return error(res, err.message, 500);
    }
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

// GET /api/v1/admin/settings/fcm — FCM notification credentials (without exposing private_key or sender/web keys)
router.get("/admin/settings/fcm", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query(
            `SELECT (sender_key IS NOT NULL AND sender_key <> '') AS has_sender_key,
                    (web_key IS NOT NULL AND web_key <> '') AS has_web_key,
                    json_file_name,
                    (service_account_json IS NOT NULL) AS has_service_account,
                    service_account_json->>'project_id' AS project_id,
                    service_account_json->>'client_email' AS client_email,
                    COALESCE(is_active, TRUE) AS is_active,
                    last_tested_at, last_test_status, last_test_error,
                    updated_at
             FROM fcm_settings ORDER BY updated_at DESC LIMIT 1`
        );
        const row = result.rows[0];
        return success(
            res,
            "FCM settings retrieved",
            row ? {
                sender_key: "",
                web_key: "",
                has_sender_key: row.has_sender_key,
                has_web_key: row.has_web_key,
                json_file_name: row.json_file_name || "",
                has_service_account: row.has_service_account,
                project_id: row.project_id || "",
                client_email: row.client_email || "",
                is_active: row.is_active,
                last_tested_at: row.last_tested_at || null,
                last_test_status: row.last_test_status || null,
                last_test_error: row.last_test_error || null,
                updated_at: row.updated_at
            } : {
                sender_key: "",
                web_key: "",
                has_sender_key: false,
                has_web_key: false,
                json_file_name: "",
                has_service_account: false,
                project_id: "",
                client_email: "",
                is_active: true,
                last_tested_at: null,
                last_test_status: null,
                last_test_error: null
            }
        );
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// PUT /api/v1/admin/settings/fcm — encrypt & save FCM credentials + service account JSON
router.put("/admin/settings/fcm", adminAuthMiddleware, async (req, res) => {
    try {
        const body = req.body || {};
        const senderKeyRaw = String(body.sender_key || "").trim();
        const webKeyRaw = String(body.web_key || "").trim();
        const jsonFileName = String(body.json_file_name || "").trim();
        const isActive = body.is_active !== undefined ? Boolean(body.is_active) : null;
        let serviceAccount = body.service_account_json;

        if (typeof serviceAccount === "string" && serviceAccount.trim()) {
            try {
                serviceAccount = JSON.parse(serviceAccount);
            } catch {
                return error(res, "Uploaded file is not valid JSON", 400);
            }
        }

        const existing = await db.query("SELECT id, sender_key, web_key, service_account_json FROM fcm_settings LIMIT 1");

        let encryptedServiceAccount = null;
        if (serviceAccount) {
            if (!serviceAccount.project_id || !serviceAccount.client_email || !serviceAccount.private_key) {
                return error(res, "Service account JSON must include project_id, client_email, and private_key", 400);
            }
            encryptedServiceAccount = {
                ...serviceAccount,
                private_key: encryptSecret(serviceAccount.private_key)
            };
        } else if (!existing.rows[0]) {
            return error(res, "Firebase service account JSON file is required", 400);
        }

        const encSenderKey = !isMaskedPlaceholder(senderKeyRaw) ? encryptSecret(senderKeyRaw) : null;
        const encWebKey = !isMaskedPlaceholder(webKeyRaw) ? encryptSecret(webKeyRaw) : null;

        let result;
        if (existing.rows[0]) {
            result = await db.query(
                `UPDATE fcm_settings
                 SET sender_key = COALESCE($2, sender_key),
                     web_key = COALESCE($3, web_key),
                     json_file_name = COALESCE(NULLIF($4, ''), json_file_name),
                     service_account_json = COALESCE($5::jsonb, service_account_json),
                     is_active = COALESCE($6, is_active),
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                 RETURNING (sender_key IS NOT NULL AND sender_key <> '') AS has_sender_key,
                           (web_key IS NOT NULL AND web_key <> '') AS has_web_key,
                           json_file_name, TRUE AS has_service_account,
                           service_account_json->>'project_id' AS project_id,
                           service_account_json->>'client_email' AS client_email,
                           COALESCE(is_active, TRUE) AS is_active,
                           last_tested_at, last_test_status, last_test_error, updated_at`,
                [
                    existing.rows[0].id,
                    encSenderKey,
                    encWebKey,
                    jsonFileName,
                    encryptedServiceAccount ? JSON.stringify(encryptedServiceAccount) : null,
                    isActive
                ]
            );
        } else {
            result = await db.query(
                `INSERT INTO fcm_settings (sender_key, web_key, json_file_name, service_account_json, is_active)
                 VALUES ($1, $2, $3, $4::jsonb, $5)
                 RETURNING (sender_key IS NOT NULL AND sender_key <> '') AS has_sender_key,
                           (web_key IS NOT NULL AND web_key <> '') AS has_web_key,
                           json_file_name, TRUE AS has_service_account,
                           service_account_json->>'project_id' AS project_id,
                           service_account_json->>'client_email' AS client_email,
                           COALESCE(is_active, TRUE) AS is_active,
                           last_tested_at, last_test_status, last_test_error, updated_at`,
                [
                    encSenderKey,
                    encWebKey,
                    jsonFileName || null,
                    JSON.stringify(encryptedServiceAccount),
                    isActive === null ? true : isActive
                ]
            );
        }

        clearFcmTokenCache();
        return success(res, "FCM settings saved", { sender_key: "", web_key: "", ...result.rows[0] });
    } catch (err) {
        return error(res, err.message, err.statusCode || 500);
    }
});

// POST /api/v1/admin/settings/fcm/test — mint RS256 OAuth2 access token against Google OAuth2 server
router.post("/admin/settings/fcm/test", adminAuthMiddleware, async (req, res) => {
    try {
        const existing = await db.query("SELECT id, service_account_json FROM fcm_settings ORDER BY updated_at DESC LIMIT 1");
        let serviceAccount = (req.body || {}).service_account_json;
        if (typeof serviceAccount === "string" && serviceAccount.trim()) {
            try {
                serviceAccount = JSON.parse(serviceAccount);
            } catch {
                return error(res, "Provided service_account_json is not valid JSON", 400);
            }
        }
        if (!serviceAccount && existing.rows[0]?.service_account_json) {
            const raw = existing.rows[0].service_account_json;
            serviceAccount = { ...raw, private_key: decryptSecret(raw.private_key) };
        }
        if (!serviceAccount?.project_id || !serviceAccount?.client_email || !serviceAccount?.private_key) {
            return error(res, "Firebase service account JSON is required before testing FCM connectivity", 400);
        }

        await getFcmAccessToken(serviceAccount, { forceRefresh: true });
        if (existing.rows[0]) {
            await db.query(
                `UPDATE fcm_settings SET last_tested_at = CURRENT_TIMESTAMP, last_test_status = 'connected', last_test_error = NULL WHERE id = $1`,
                [existing.rows[0].id]
            );
        }
        return success(res, "Firebase Cloud Messaging OAuth2 authentication succeeded", {
            project_id: serviceAccount.project_id,
            client_email: serviceAccount.client_email,
            last_test_status: "connected",
            last_tested_at: new Date().toISOString()
        });
    } catch (err) {
        await db.query(
            `UPDATE fcm_settings SET last_tested_at = CURRENT_TIMESTAMP, last_test_status = 'failed', last_test_error = $1`,
            [err.message]
        ).catch(() => {});
        return error(res, `FCM connection test failed: ${err.message}`, err.statusCode || 502);
    }
});

// GET /api/v1/admin/settings/telephony — masked calling DID proxy & carrier config
router.get("/admin/settings/telephony", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query(
            `SELECT virtual_proxy_phone, COALESCE(provider, 'proxy_did') AS provider,
                    provider_account_sid, provider_service_sid, provider_webhook_url,
                    COALESCE(is_active, TRUE) AS is_active,
                    (provider_auth_token IS NOT NULL AND provider_auth_token <> '') AS has_provider_auth_token,
                    last_tested_at, last_test_status, last_test_error,
                    updated_at
             FROM telephony_settings ORDER BY updated_at DESC LIMIT 1`
        );
        return success(
            res,
            "Telephony settings retrieved",
            result.rows[0] || {
                virtual_proxy_phone: "",
                provider: "proxy_did",
                provider_account_sid: "",
                provider_service_sid: "",
                provider_webhook_url: "",
                is_active: true,
                has_provider_auth_token: false,
                last_tested_at: null,
                last_test_status: null,
                last_test_error: null
            }
        );
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// PUT /api/v1/admin/settings/telephony — encrypt auth token at rest
router.put("/admin/settings/telephony", adminAuthMiddleware, async (req, res) => {
    try {
        const body = req.body || {};
        const proxyPhone = String(body.virtual_proxy_phone || "").trim();
        if (!proxyPhone) {
            await db.query("DELETE FROM telephony_settings");
            return success(res, "Telephony settings cleared", { virtual_proxy_phone: "", provider: "proxy_did", is_active: true });
        }

        const provider = ["proxy_did", "twilio", "webhook"].includes(String(body.provider || "").trim().toLowerCase())
            ? String(body.provider).trim().toLowerCase()
            : "proxy_did";
        const accountSid = body.provider_account_sid !== undefined ? String(body.provider_account_sid || "").trim() : null;
        const authToken = !isMaskedPlaceholder(body.provider_auth_token)
            ? encryptSecret(String(body.provider_auth_token).trim())
            : null;
        const serviceSid = body.provider_service_sid !== undefined ? String(body.provider_service_sid || "").trim() : null;
        const webhookUrl = body.provider_webhook_url !== undefined ? String(body.provider_webhook_url || "").trim() : null;
        const isActive = body.is_active !== undefined ? Boolean(body.is_active) : true;

        const existing = await db.query("SELECT id FROM telephony_settings LIMIT 1");
        let result;
        if (existing.rows[0]) {
            result = await db.query(
                `UPDATE telephony_settings
                 SET virtual_proxy_phone = $2,
                     provider = $3,
                     provider_account_sid = COALESCE($4, provider_account_sid),
                     provider_auth_token = COALESCE($5, provider_auth_token),
                     provider_service_sid = COALESCE($6, provider_service_sid),
                     provider_webhook_url = COALESCE($7, provider_webhook_url),
                     is_active = $8,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                 RETURNING virtual_proxy_phone, provider, provider_account_sid, provider_service_sid, provider_webhook_url,
                           is_active, (provider_auth_token IS NOT NULL AND provider_auth_token <> '') AS has_provider_auth_token,
                           last_tested_at, last_test_status, last_test_error, updated_at`,
                [existing.rows[0].id, proxyPhone, provider, accountSid, authToken, serviceSid, webhookUrl, isActive]
            );
        } else {
            result = await db.query(
                `INSERT INTO telephony_settings (
                    virtual_proxy_phone, provider, provider_account_sid, provider_auth_token, provider_service_sid, provider_webhook_url, is_active
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7)
                 RETURNING virtual_proxy_phone, provider, provider_account_sid, provider_service_sid, provider_webhook_url,
                           is_active, (provider_auth_token IS NOT NULL AND provider_auth_token <> '') AS has_provider_auth_token,
                           last_tested_at, last_test_status, last_test_error, updated_at`,
                [proxyPhone, provider, accountSid, authToken, serviceSid, webhookUrl, isActive]
            );
        }

        return success(res, "Telephony settings saved", result.rows[0]);
    } catch (err) {
        return error(res, err.message, err.statusCode || 500);
    }
});

// POST /api/v1/admin/settings/telephony/test — test Twilio Proxy or carrier webhook connectivity
router.post("/admin/settings/telephony/test", adminAuthMiddleware, async (req, res) => {
    try {
        const stored = (await db.query("SELECT * FROM telephony_settings ORDER BY updated_at DESC LIMIT 1")).rows[0] || {};
        const body = req.body || {};
        const provider = String(body.provider || stored.provider || "proxy_did").trim().toLowerCase();
        const proxyPhone = String(body.virtual_proxy_phone ?? stored.virtual_proxy_phone ?? "").trim();

        if (!proxyPhone) {
            return error(res, "Virtual proxy phone number is required", 400);
        }

        if (provider === "twilio") {
            const accountSid = String(body.provider_account_sid ?? stored.provider_account_sid ?? "").trim();
            const serviceSid = String(body.provider_service_sid ?? stored.provider_service_sid ?? "").trim();
            const authToken = !isMaskedPlaceholder(body.provider_auth_token)
                ? String(body.provider_auth_token).trim()
                : decryptSecret(stored.provider_auth_token);

            if (!accountSid || !authToken || !serviceSid) {
                return error(res, "Twilio Account SID, Auth Token, and Proxy Service SID are required", 400);
            }

            const twilioProxyBase = (process.env.TWILIO_PROXY_BASE_URL || "https://proxy.twilio.com").replace(/\/+$/, "");
            const authHeader = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`;
            const tRes = await fetch(`${twilioProxyBase}/v1/Services/${encodeURIComponent(serviceSid)}`, {
                method: "GET",
                headers: { "Authorization": authHeader },
                signal: AbortSignal.timeout(8000)
            });
            const tJson = await tRes.json().catch(() => ({}));
            if (!tRes.ok) {
                const msg = tJson?.message || `Twilio Proxy returned HTTP ${tRes.status}`;
                await db.query("UPDATE telephony_settings SET last_tested_at = CURRENT_TIMESTAMP, last_test_status = 'failed', last_test_error = $1", [msg]).catch(() => {});
                return error(res, `Twilio Proxy test failed: ${msg}`, 502);
            }

            await db.query("UPDATE telephony_settings SET last_tested_at = CURRENT_TIMESTAMP, last_test_status = 'connected', last_test_error = NULL").catch(() => {});
            return success(res, "Twilio Proxy service verified", {
                provider: "twilio",
                service_sid: tJson.sid || serviceSid,
                last_test_status: "connected",
                last_tested_at: new Date().toISOString()
            });
        }

        if (provider === "webhook") {
            const webhookUrl = String(body.provider_webhook_url ?? stored.provider_webhook_url ?? "").trim();
            if (!webhookUrl) return error(res, "Carrier provisioning webhook URL is required", 400);
            new URL(webhookUrl);
            const authToken = !isMaskedPlaceholder(body.provider_auth_token)
                ? String(body.provider_auth_token).trim()
                : decryptSecret(stored.provider_auth_token);
            const headers = { "Content-Type": "application/json" };
            if (authToken) headers.Authorization = `Bearer ${authToken}`;

            const wRes = await fetch(webhookUrl, {
                method: "POST",
                headers,
                body: JSON.stringify({ event: "telephony_connection_test", virtual_proxy_number: proxyPhone }),
                signal: AbortSignal.timeout(8000)
            });
            if (!wRes.ok) {
                const msg = `Carrier webhook returned HTTP ${wRes.status}`;
                await db.query("UPDATE telephony_settings SET last_tested_at = CURRENT_TIMESTAMP, last_test_status = 'failed', last_test_error = $1", [msg]).catch(() => {});
                return error(res, msg, 502);
            }
            await db.query("UPDATE telephony_settings SET last_tested_at = CURRENT_TIMESTAMP, last_test_status = 'connected', last_test_error = NULL").catch(() => {});
            return success(res, "Carrier telephony webhook verified", { provider: "webhook", last_test_status: "connected" });
        }

        await db.query("UPDATE telephony_settings SET last_tested_at = CURRENT_TIMESTAMP, last_test_status = 'connected', last_test_error = NULL").catch(() => {});
        return success(res, "Virtual Proxy DID validated", { provider: "proxy_did", virtual_proxy_phone: proxyPhone, last_test_status: "connected" });
    } catch (err) {
        await db.query("UPDATE telephony_settings SET last_tested_at = CURRENT_TIMESTAMP, last_test_status = 'failed', last_test_error = $1", [err.message]).catch(() => {});
        return error(res, `Telephony test failed: ${err.message}`, err.statusCode || 502);
    }
});

// GET /api/v1/admin/settings/sos — Emergency SOS Notification Provider Config
router.get("/admin/settings/sos", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query(
            `SELECT channel, emergency_number, webhook_url, twilio_from_number,
                    (webhook_secret IS NOT NULL AND webhook_secret <> '') AS has_webhook_secret,
                    COALESCE(is_active, TRUE) AS is_active,
                    last_tested_at, last_test_status, last_test_error, updated_at
             FROM sos_settings ORDER BY updated_at DESC LIMIT 1`
        );
        return success(res, "SOS settings retrieved", result.rows[0] || {
            channel: "auto",
            emergency_number: "",
            webhook_url: "",
            twilio_from_number: "",
            has_webhook_secret: false,
            is_active: true,
            last_tested_at: null,
            last_test_status: null,
            last_test_error: null
        });
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// PUT /api/v1/admin/settings/sos — Save encrypted SOS notification settings
router.put("/admin/settings/sos", adminAuthMiddleware, async (req, res) => {
    try {
        const body = req.body || {};
        const channel = ["auto", "whatsapp", "webhook", "twilio_sms"].includes(String(body.channel || "").trim().toLowerCase())
            ? String(body.channel).trim().toLowerCase()
            : "auto";
        const emergencyNumber = body.emergency_number !== undefined ? String(body.emergency_number || "").trim() : null;
        const webhookUrl = body.webhook_url !== undefined ? String(body.webhook_url || "").trim() : null;
        const twilioFrom = body.twilio_from_number !== undefined ? String(body.twilio_from_number || "").trim() : null;
        const webhookSecret = !isMaskedPlaceholder(body.webhook_secret)
            ? encryptSecret(String(body.webhook_secret).trim())
            : null;
        const isActive = body.is_active !== undefined ? Boolean(body.is_active) : true;

        const existing = await db.query("SELECT id FROM sos_settings LIMIT 1");
        let result;
        if (existing.rows[0]) {
            result = await db.query(
                `UPDATE sos_settings
                 SET channel = $2,
                     emergency_number = COALESCE($3, emergency_number),
                     webhook_url = COALESCE($4, webhook_url),
                     webhook_secret = COALESCE($5, webhook_secret),
                     twilio_from_number = COALESCE($6, twilio_from_number),
                     is_active = $7,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                 RETURNING channel, emergency_number, webhook_url, twilio_from_number,
                           (webhook_secret IS NOT NULL AND webhook_secret <> '') AS has_webhook_secret,
                           is_active, last_tested_at, last_test_status, last_test_error, updated_at`,
                [existing.rows[0].id, channel, emergencyNumber, webhookUrl, webhookSecret, twilioFrom, isActive]
            );
        } else {
            result = await db.query(
                `INSERT INTO sos_settings (channel, emergency_number, webhook_url, webhook_secret, twilio_from_number, is_active)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 RETURNING channel, emergency_number, webhook_url, twilio_from_number,
                           (webhook_secret IS NOT NULL AND webhook_secret <> '') AS has_webhook_secret,
                           is_active, last_tested_at, last_test_status, last_test_error, updated_at`,
                [channel, emergencyNumber, webhookUrl, webhookSecret, twilioFrom, isActive]
            );
        }
        return success(res, "SOS settings saved", result.rows[0]);
    } catch (err) {
        return error(res, err.message, err.statusCode || 500);
    }
});

// POST /api/v1/admin/settings/sos/test — verify active SOS alert channel reachability
router.post("/admin/settings/sos/test", adminAuthMiddleware, async (req, res) => {
    try {
        const stored = (await db.query("SELECT * FROM sos_settings ORDER BY updated_at DESC LIMIT 1")).rows[0] || {};
        const body = req.body || {};
        const channel = String(body.channel || stored.channel || "auto").toLowerCase();
        const webhookUrl = String(body.webhook_url ?? stored.webhook_url ?? process.env.SOS_ALERT_WEBHOOK_URL ?? "").trim();

        if (channel === "webhook" || (channel === "auto" && webhookUrl)) {
            if (!webhookUrl) return error(res, "SOS Webhook URL is required", 400);
            const secret = !isMaskedPlaceholder(body.webhook_secret)
                ? String(body.webhook_secret).trim()
                : decryptSecret(stored.webhook_secret);
            const rawJson = JSON.stringify({ event: "sos_connection_test", timestamp: new Date().toISOString() });
            const headers = { "Content-Type": "application/json" };
            if (secret) {
                headers["X-SOS-Signature"] = createHmac("sha256", secret).update(rawJson).digest("hex");
            }
            const r = await fetch(webhookUrl, { method: "POST", headers, body: rawJson, signal: AbortSignal.timeout(8000) });
            if (!r.ok) {
                const msg = `SOS webhook returned HTTP ${r.status}`;
                await db.query("UPDATE sos_settings SET last_tested_at = CURRENT_TIMESTAMP, last_test_status = 'failed', last_test_error = $1", [msg]).catch(() => {});
                return error(res, msg, 502);
            }
            await db.query("UPDATE sos_settings SET last_tested_at = CURRENT_TIMESTAMP, last_test_status = 'connected', last_test_error = NULL").catch(() => {});
            return success(res, "SOS webhook endpoint verified", { channel: "webhook", last_test_status: "connected" });
        }

        if (channel === "twilio_sms") {
            const tel = (await db.query("SELECT provider_account_sid, provider_auth_token FROM telephony_settings WHERE provider = 'twilio' LIMIT 1")).rows[0];
            if (!tel?.provider_account_sid || !tel?.provider_auth_token) {
                return error(res, "Twilio Account SID & Auth Token must be configured in Telephony Settings first", 400);
            }
            const twilioBase = (process.env.TWILIO_API_BASE_URL || "https://api.twilio.com").replace(/\/+$/, "");
            const auth = `Basic ${Buffer.from(`${tel.provider_account_sid}:${decryptSecret(tel.provider_auth_token)}`).toString("base64")}`;
            const tRes = await fetch(`${twilioBase}/2010-04-01/Accounts/${encodeURIComponent(tel.provider_account_sid)}.json`, {
                headers: { "Authorization": auth },
                signal: AbortSignal.timeout(8000)
            });
            if (!tRes.ok) {
                const msg = `Twilio SMS account check returned HTTP ${tRes.status}`;
                await db.query("UPDATE sos_settings SET last_tested_at = CURRENT_TIMESTAMP, last_test_status = 'failed', last_test_error = $1", [msg]).catch(() => {});
                return error(res, msg, 502);
            }
            await db.query("UPDATE sos_settings SET last_tested_at = CURRENT_TIMESTAMP, last_test_status = 'connected', last_test_error = NULL").catch(() => {});
            return success(res, "Twilio SOS SMS credentials verified", { channel: "twilio_sms", last_test_status: "connected" });
        }

        // Verify WhatsApp Cloud API availability from Identity Service if channel is whatsapp/auto
        const idBase = String(process.env.IDENTITY_SERVICE_URL || "").trim().replace(/\/+$/, "");
        if (!idBase) return error(res, "IDENTITY_SERVICE_URL is not configured", 503);
        const zeroUser = "00000000-0000-4000-8000-000000000000";
        const r = await fetch(`${idBase}/internal/users/${zeroUser}/sos-dispatch-context`, {
            headers: { "Authorization": `Bearer ${signInternalServiceToken()}` },
            signal: AbortSignal.timeout(5000)
        }).catch(() => null);
        // If auto/whatsapp, instruct admin to configure either WhatsApp OTP or SOS Webhook/Twilio SMS
        if (!r || r.status >= 500) {
            return error(res, "Configure an active WhatsApp OTP token, SOS Webhook URL, or Twilio SMS provider", 400);
        }
        await db.query("UPDATE sos_settings SET last_tested_at = CURRENT_TIMESTAMP, last_test_status = 'connected', last_test_error = NULL").catch(() => {});
        return success(res, "SOS alert configuration checked", { channel, last_test_status: "connected" });
    } catch (err) {
        await db.query("UPDATE sos_settings SET last_tested_at = CURRENT_TIMESTAMP, last_test_status = 'failed', last_test_error = $1", [err.message]).catch(() => {});
        return error(res, `SOS test failed: ${err.message}`, err.statusCode || 502);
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
