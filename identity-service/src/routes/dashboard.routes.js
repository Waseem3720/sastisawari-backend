const express = require("express");
const router = express.Router();
const db = require("../config/db");
const { adminAuthMiddleware } = require("../middleware/role.middleware");
const { success, error } = require("../utils/response");
const { randomUUID } = require("crypto");
const nodemailer = require("nodemailer");
const {
    getRawSetting,
    sanitizeSettingForAdmin,
    loadDecryptedSetting,
    saveEncryptedSetting,
    recordTestResult
} = require("../utils/providerSettings");
const { isMaskedPlaceholder } = require("../utils/secretCrypto");
const { fetchGoogleJwks } = require("../utils/googleOAuth");

/**
 * Admin Dashboard ke woh resources jo identity-service ke paas hain.
 * Documents, Rewards, Incentive Levels aur Dispatch Users generic JSONB store
 * mein rakhe jate hain; Vehicles master catalog real tables se aata hai.
 */
const GENERIC_TYPES = ["documents", "rewards/categories", "incentives/levels", "dispatch/users"];

// Tables & safe non-destructive column migrations ensure kar lo.
(async () => {
    try {
        await db.query(`CREATE TABLE IF NOT EXISTS dashboard_resources (
            id UUID PRIMARY KEY,
            resource_type VARCHAR(80) NOT NULL,
            data JSONB NOT NULL,
            created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        )`);
        await db.query(`CREATE INDEX IF NOT EXISTS idx_dashboard_resources_type ON dashboard_resources(resource_type)`);
        await db.query(`CREATE TABLE IF NOT EXISTS dashboard_settings (
            key VARCHAR(120) PRIMARY KEY,
            value JSONB NOT NULL,
            updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        )`);
        await db.query(`ALTER TABLE users ALTER COLUMN phone_number DROP NOT NULL`);
        await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub VARCHAR(255) UNIQUE`);
        await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_provider VARCHAR(30) DEFAULT 'phone'`);
        await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_email_verified BOOLEAN DEFAULT FALSE`);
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

// Generic CRUD — har dashboard resource ke liye same behaviour.
GENERIC_TYPES.forEach((type) => {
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
            const removed = await deleteResource(type, req.params.id);
            if (!removed) return error(res, "Record not found", 404);
            return success(res, "Record deleted");
        } catch (err) {
            return error(res, err.message, 500);
        }
    });
});

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function mapHierarchyRow(row) {
    const rawStatus = String(row.status || "active");
    const statusLabel = rawStatus.charAt(0).toUpperCase() + rawStatus.slice(1).toLowerCase();
    const typeLabel = row.primary_role === "driver" ? "Driver" : "Passenger";
    const referredBy = row.referrer_name || row.referrer_code || row.referrer_phone || "—";

    return {
        id: row.id,
        user_id: row.id,
        name: row.full_name || row.phone_number || row.email || row.referral_code || "Unnamed User",
        full_name: row.full_name || null,
        phone_number: row.phone_number || null,
        type: typeLabel,
        referralCode: row.referral_code || "—",
        referral_code: row.referral_code || null,
        referredBy,
        referredByCode: row.referrer_code || null,
        referred_by_user_id: row.referred_by_user_id || null,
        level: Number(row.depth ?? 0),
        depth: Number(row.depth ?? 0),
        directReferrals: Number(row.direct_referrals_count ?? 0),
        totalRides: Number(row.total_trips_completed ?? 0),
        status: statusLabel
    };
}

// Incentive hierarchy — full referral directory or specific user's 20-level upline chain.
router.get("/admin/incentives/hierarchy", adminAuthMiddleware, async (req, res) => {
    try {
        const userId = String(req.query.userId || "").trim();
        if (userId) {
            if (!UUID_REGEX.test(userId)) {
                return error(res, "Valid userId UUID is required", 400);
            }
            const tree = await db.query(
                `SELECT u.id,
                        u.full_name,
                        u.phone_number,
                        u.email,
                        u.primary_role,
                        u.referral_code,
                        u.status,
                        u.total_trips_completed,
                        u.referred_by_user_id,
                        ref.full_name AS referrer_name,
                        ref.referral_code AS referrer_code,
                        ref.phone_number AS referrer_phone,
                        drt.depth::int AS depth,
                        (SELECT COUNT(*)::int FROM users d WHERE d.referred_by_user_id = u.id) AS direct_referrals_count
                 FROM driver_referral_tree drt
                 JOIN users u ON drt.ancestor_driver_id = u.id
                 LEFT JOIN users ref ON ref.id = u.referred_by_user_id
                 WHERE drt.descendant_driver_id = $1 AND drt.depth <= 20
                 ORDER BY drt.depth ASC`,
                [userId]
            );
            return success(res, "Hierarchy tree retrieved", tree.rows.map(mapHierarchyRow));
        }

        const directory = await db.query(
            `SELECT u.id,
                    u.full_name,
                    u.phone_number,
                    u.email,
                    u.primary_role,
                    u.referral_code,
                    u.status,
                    u.total_trips_completed,
                    u.referred_by_user_id,
                    ref.full_name AS referrer_name,
                    ref.referral_code AS referrer_code,
                    ref.phone_number AS referrer_phone,
                    COALESCE(
                        (SELECT MAX(drt.depth) FROM driver_referral_tree drt WHERE drt.descendant_driver_id = u.id),
                        CASE WHEN u.referred_by_user_id IS NOT NULL THEN 1 ELSE 0 END
                    )::int AS depth,
                    (SELECT COUNT(*)::int FROM users d WHERE d.referred_by_user_id = u.id) AS direct_referrals_count
             FROM users u
             LEFT JOIN users ref ON ref.id = u.referred_by_user_id
             WHERE u.primary_role IN ('passenger', 'driver')
               AND (
                   u.referred_by_user_id IS NOT NULL
                   OR EXISTS (SELECT 1 FROM users child WHERE child.referred_by_user_id = u.id)
                   OR EXISTS (
                       SELECT 1 FROM driver_referral_tree drt
                       WHERE drt.ancestor_driver_id = u.id OR drt.descendant_driver_id = u.id
                   )
               )
             ORDER BY depth ASC, direct_referrals_count DESC, u.created_at DESC
             LIMIT 500`
        );

        return success(res, "Hierarchy directory retrieved", directory.rows.map(mapHierarchyRow));
    } catch (err) {
        return error(res, err.message, 500);
    }
});

const ALLOWED_MAP_TYPES = new Set(["Mapbox", "Google Map"]);

function normalizeMapSettings(raw = {}) {
    const value = raw && typeof raw === "object" ? { ...raw } : {};
    value.mapType = ALLOWED_MAP_TYPES.has(value.mapType) ? value.mapType : "Mapbox";
    return value;
}

// Generic encrypted-aware settings store: GET/PUT /admin/settings/:key
router.get("/admin/settings/:key", adminAuthMiddleware, async (req, res) => {
    try {
        const row = await getRawSetting(req.params.key);
        if (!row) {
            return success(
                res,
                "Settings retrieved",
                req.params.key === "sasti-sawari-map-settings" ? { mapType: "Mapbox", enabled: true } : {}
            );
        }
        const sanitized = sanitizeSettingForAdmin(req.params.key, row.value);
        return success(res, "Settings retrieved", {
            ...(req.params.key === "sasti-sawari-map-settings" ? normalizeMapSettings(sanitized) : sanitized),
            updated_at: row.updated_at
        });
    } catch (err) {
        return error(res, err.message, err.statusCode || 500);
    }
});

router.put("/admin/settings/:key", adminAuthMiddleware, async (req, res) => {
    try {
        const payload = req.body || {};
        if (req.params.key === "sasti-sawari-map-settings") {
            const requestedType = String(payload.mapType ?? "Mapbox").trim();
            if (!ALLOWED_MAP_TYPES.has(requestedType)) {
                return error(res, "Invalid mapType. Allowed options are 'Mapbox' or 'Google Map'.", 400);
            }
            payload.mapType = requestedType;
        }
        if (req.params.key === "sasti-sawari-driver-incentive" && Object.prototype.hasOwnProperty.call(payload, "negativeThreshold")) {
            const rawThreshold = payload.negativeThreshold;
            const isBlankString = typeof rawThreshold === "string" && rawThreshold.trim() === "";
            const parsedThreshold = (
                rawThreshold === null ||
                typeof rawThreshold === "boolean" ||
                typeof rawThreshold === "object" ||
                isBlankString
            ) ? NaN : Number(rawThreshold);
            if (!Number.isFinite(parsedThreshold) || parsedThreshold < 0) {
                return error(res, "Invalid negativeThreshold. Must be a finite non-negative number.", 400);
            }
            payload.negativeThreshold = parsedThreshold;
        }
        const saved = await saveEncryptedSetting(req.params.key, payload);
        return success(
            res,
            "Settings saved",
            req.params.key === "sasti-sawari-map-settings" ? normalizeMapSettings(saved) : saved
        );
    } catch (err) {
        return error(res, err.message, err.statusCode || 500);
    }
});

// WhatsApp OTP Cloud API Connection Test (uses form inputs or stored encrypted credentials)
router.post("/admin/settings/whatsapp-otp/test", adminAuthMiddleware, async (req, res) => {
    const key = "sasti-sawari-whatsapp-otp";
    try {
        const stored = (await loadDecryptedSetting(key)) || {};
        const body = req.body || {};
        const accessToken = !isMaskedPlaceholder(body.accessToken) ? String(body.accessToken).trim() : String(stored.accessToken || "").trim();
        const phoneNumberId = String(body.phoneNumberId ?? stored.phoneNumberId ?? "").trim();
        const graphVersion = String(body.graphVersion ?? stored.graphVersion ?? "v19.0").trim() || "v19.0";

        if (!accessToken || !phoneNumberId) {
            return error(res, "WhatsApp Access Token and Phone Number ID are required to test the connection", 400);
        }

        const graphBase = (process.env.WHATSAPP_API_BASE_URL || "https://graph.facebook.com").replace(/\/+$/, "");
        const testUrl = `${graphBase}/${graphVersion}/${encodeURIComponent(phoneNumberId)}?fields=id,display_phone_number,verified_name,quality_rating`;
        const waRes = await fetch(testUrl, {
            method: "GET",
            headers: { "Authorization": `Bearer ${accessToken}` },
            signal: AbortSignal.timeout(8000)
        });
        const waJson = await waRes.json().catch(() => ({}));
        if (!waRes.ok) {
            const msg = waJson?.error?.message || `Meta Graph API returned HTTP ${waRes.status}`;
            const diag = await recordTestResult(key, { ok: false, message: msg });
            return error(res, `WhatsApp connection test failed: ${msg}`, 502, diag);
        }

        const diag = await recordTestResult(key, { ok: true });
        return success(res, "WhatsApp Cloud API connection verified", { ...waJson, ...diag });
    } catch (err) {
        await recordTestResult(key, { ok: false, message: err.message }).catch(() => {});
        return error(res, `WhatsApp connection test failed: ${err.message}`, err.statusCode || 502);
    }
});

// Map Provider Connection Test (Mapbox / Google Map)
router.post("/admin/settings/map/test", adminAuthMiddleware, async (req, res) => {
    const key = "sasti-sawari-map-settings";
    try {
        const stored = (await loadDecryptedSetting(key)) || {};
        const body = req.body || {};
        const rawType = String(body.mapType ?? stored.mapType ?? "Mapbox").trim();
        const mapType = rawType || "Mapbox";
        if (!ALLOWED_MAP_TYPES.has(mapType)) {
            return error(res, "Unsupported mapType. Only 'Mapbox' and 'Google Map' are supported.", 400);
        }

        const googleServerKey = !isMaskedPlaceholder(body.googleServerKey)
            ? String(body.googleServerKey).trim()
            : String(stored.googleServerKey || "").trim();
        const googleKey = !isMaskedPlaceholder(body.googleKey)
            ? String(body.googleKey).trim()
            : String(stored.googleKey || "").trim();
        const mapboxToken = !isMaskedPlaceholder(body.mapboxToken)
            ? String(body.mapboxToken).trim()
            : String(stored.mapboxToken || "").trim();

        if (mapType === "Google Map") {
            const activeKey = googleServerKey || googleKey;
            if (!activeKey) {
                return error(res, "A Google Maps API key is required to test Google Map connectivity", 400);
            }
            const base = (process.env.GOOGLE_MAPS_API_BASE_URL || "https://maps.googleapis.com").replace(/\/+$/, "");
            const gRes = await fetch(
                `${base}/maps/api/geocode/json?address=Lahore,Pakistan&key=${encodeURIComponent(activeKey)}`,
                { signal: AbortSignal.timeout(8000) }
            );
            const gData = await gRes.json().catch(() => ({}));
            if (!gRes.ok || (gData.status && gData.status !== "OK" && gData.status !== "ZERO_RESULTS")) {
                const msg = gData.error_message || gData.status || `HTTP ${gRes.status}`;
                const diag = await recordTestResult(key, { ok: false, message: msg });
                return error(res, `Google Maps API test failed: ${msg}`, 502, diag);
            }
            const diag = await recordTestResult(key, { ok: true });
            return success(res, "Google Maps API key verified", { provider: "Google Map", status: gData.status || "OK", ...diag });
        }

        if (!mapboxToken) {
            return error(res, "Mapbox Access Token is required to test Mapbox connectivity", 400);
        }
        const base = (process.env.MAPBOX_API_BASE_URL || "https://api.mapbox.com").replace(/\/+$/, "");
        const mRes = await fetch(
            `${base}/geocoding/v5/mapbox.places/Lahore.json?limit=1&access_token=${encodeURIComponent(mapboxToken)}`,
            { signal: AbortSignal.timeout(8000) }
        );
        const mData = await mRes.json().catch(() => ({}));
        if (!mRes.ok) {
            const msg = mData?.message || `Mapbox returned HTTP ${mRes.status}`;
            const diag = await recordTestResult(key, { ok: false, message: msg });
            return error(res, `Mapbox API test failed: ${msg}`, 502, diag);
        }
        const diag = await recordTestResult(key, { ok: true });
        return success(res, "Mapbox access token verified", { provider: "Mapbox", features: (mData.features || []).length, ...diag });
    } catch (err) {
        await recordTestResult(key, { ok: false, message: err.message }).catch(() => {});
        return error(res, `Map connection test failed: ${err.message}`, err.statusCode || 502);
    }
});

// Google OAuth Connection / Discovery Test
router.post("/admin/settings/google-oauth/test", adminAuthMiddleware, async (req, res) => {
    const key = "sasti-sawari-general-settings";
    try {
        const stored = (await loadDecryptedSetting(key)) || {};
        const body = req.body || {};
        const clientId = String(body.clientId ?? stored.clientId ?? "").trim();
        const redirectUri = String(body.redirectUri ?? stored.redirectUri ?? "").trim();

        if (!clientId) {
            return error(res, "Google OAuth Client ID is required", 400);
        }
        if (redirectUri) {
            try {
                new URL(redirectUri);
            } catch {
                return error(res, "Authorized Redirect URI must be a valid http/https URL", 400);
            }
        }

        const jwks = await fetchGoogleJwks(true);
        const diag = await recordTestResult(key, { ok: true });
        return success(res, "Google OAuth discovery & signing keys verified", {
            client_id: clientId,
            jwks_keys_loaded: jwks.size,
            ...diag
        });
    } catch (err) {
        await recordTestResult(key, { ok: false, message: err.message }).catch(() => {});
        return error(res, `Google OAuth test failed: ${err.message}`, err.statusCode || 502);
    }
});

// SMTP test — form values or stored encrypted credentials se asli test email bhejta hai.
router.post("/admin/settings/smtp/test", adminAuthMiddleware, async (req, res) => {
    const key = "sasti-sawari-smtp-settings";
    const stored = (await loadDecryptedSetting(key)) || {};
    const body = req.body || {};
    const host = String(body.host ?? stored.host ?? "").trim();
    const port = body.port ?? stored.port;
    const userName = String(body.userName ?? stored.userName ?? "").trim();
    const password = !isMaskedPlaceholder(body.password) ? String(body.password) : String(stored.password || "");
    const encryption = String(body.encryption ?? stored.encryption ?? "TLS").trim();
    const recipient = String(body.recipient || "").trim();

    if (!recipient) return error(res, "Recipient email is required", 400);
    if (!host || !port || !userName || !password) {
        return error(res, "SMTP host, port, user name and password are required", 400);
    }

    const secure = String(encryption || "").toUpperCase() === "SSL" || Number(port) === 465;
    const transporter = nodemailer.createTransport({
        host,
        port: Number(port),
        secure,
        auth: { user: userName, pass: password },
        connectionTimeout: 10000
    });

    try {
        await transporter.verify();
        await transporter.sendMail({
            from: userName,
            to: recipient,
            subject: "Sasti Sawari — SMTP test email",
            text: "This test email was sent using Sasti Sawari SMTP settings."
        });
        const diag = await recordTestResult(key, { ok: true });
        return success(res, `Test email sent to ${recipient}`, diag);
    } catch (err) {
        await recordTestResult(key, { ok: false, message: err.message }).catch(() => {});
        return error(res, `SMTP test failed: ${err.message}`, 502);
    } finally {
        transporter.close();
    }
});

// Vehicle master catalog CRUD (real tables).
function vehicleTable(kind) {
    if (kind === "types") return "vehicle_types";
    if (kind === "brands") return "vehicle_brands";
    if (kind === "models") return "vehicle_models";
    return null;
}

["types", "brands", "models"].forEach((kind) => {
    const table = vehicleTable(kind);

    router.get(`/admin/vehicles/${kind}`, adminAuthMiddleware, async (req, res) => {
        try {
            const result = await db.query(`SELECT * FROM ${table} ORDER BY created_at ASC`);
            return success(res, "Records retrieved", result.rows);
        } catch (err) {
            return error(res, err.message, 500);
        }
    });

    router.post(`/admin/vehicles/${kind}`, adminAuthMiddleware, async (req, res) => {
        try {
            const payload = req.body || {};
            const keys = Object.keys(payload).filter((key) => key !== "id" && key !== "created_at");
            if (!keys.length) return error(res, "No fields provided", 400);
            const columns = keys.join(", ");
            const placeholders = keys.map((_, index) => `$${index + 1}`).join(", ");
            const values = keys.map((key) => payload[key]);
            const result = await db.query(
                `INSERT INTO ${table} (${columns}) VALUES (${placeholders}) RETURNING *`,
                values
            );
            return success(res, "Record created", result.rows[0], 201);
        } catch (err) {
            return error(res, err.message, 500);
        }
    });

    router.put(`/admin/vehicles/${kind}/:id`, adminAuthMiddleware, async (req, res) => {
        try {
            const payload = req.body || {};
            const keys = Object.keys(payload).filter((key) => key !== "id" && key !== "created_at");
            if (!keys.length) return error(res, "No fields provided", 400);
            const sets = keys.map((key, index) => `${key} = $${index + 1}`).join(", ");
            const values = keys.map((key) => payload[key]);
            values.push(req.params.id);
            const result = await db.query(
                `UPDATE ${table} SET ${sets} WHERE id = $${values.length} RETURNING *`,
                values
            );
            if (!result.rows[0]) return error(res, "Record not found", 404);
            return success(res, "Record updated", result.rows[0]);
        } catch (err) {
            return error(res, err.message, 500);
        }
    });

    router.delete(`/admin/vehicles/${kind}/:id`, adminAuthMiddleware, async (req, res) => {
        try {
            const result = await db.query(`DELETE FROM ${table} WHERE id = $1 RETURNING id`, [req.params.id]);
            if (!result.rows[0]) return error(res, "Record not found", 404);
            return success(res, "Record deleted");
        } catch (err) {
            return error(res, err.message, 500);
        }
    });
});

module.exports = router;
