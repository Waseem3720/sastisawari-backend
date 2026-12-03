const crypto = require("crypto");
const db = require("../config/db");
const NotificationModel = require("../models/notification.model");
const { decryptSecret } = require("./secretCrypto");

const tokenCache = new Map();

function clearFcmTokenCache() {
    tokenCache.clear();
}

function base64Url(input) {
    return Buffer.from(input)
        .toString("base64")
        .replace(/=/g, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
}

async function getFcmServiceAccount() {
    const res = await db.query(
        "SELECT service_account_json, COALESCE(is_active, TRUE) AS is_active FROM fcm_settings ORDER BY updated_at DESC LIMIT 1"
    );
    const row = res.rows[0];
    if (row && row.is_active === false) {
        const err = new Error("Firebase Cloud Messaging (FCM) is disabled in Dashboard Settings.");
        err.statusCode = 503;
        throw err;
    }
    const rawSa = row ? row.service_account_json : null;
    const sa = rawSa ? { ...rawSa, private_key: decryptSecret(rawSa.private_key) } : null;
    if (!sa || !sa.project_id || !sa.client_email || !sa.private_key) {
        const err = new Error("FCM service account credentials are not configured in Dashboard General Settings.");
        err.statusCode = 503;
        throw err;
    }
    return sa;
}

async function getFcmAccessToken(serviceAccount, { forceRefresh = false } = {}) {
    const cacheKey = `${serviceAccount.project_id}:${serviceAccount.client_email}`;
    const cached = tokenCache.get(cacheKey);
    if (!forceRefresh && cached && cached.expiresAt > Date.now() + 60000) {
        return cached.accessToken;
    }

    const oauthUrl = process.env.FCM_OAUTH_TOKEN_URL || "https://oauth2.googleapis.com/token";
    const now = Math.floor(Date.now() / 1000);
    const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = base64Url(JSON.stringify({
        iss: serviceAccount.client_email,
        scope: "https://www.googleapis.com/auth/firebase.messaging",
        aud: "https://oauth2.googleapis.com/token",
        iat: now,
        exp: now + 3600
    }));

    const unsigned = `${header}.${claims}`;
    const signer = crypto.createSign("RSA-SHA256");
    signer.update(unsigned);
    const signature = signer
        .sign(serviceAccount.private_key, "base64")
        .replace(/=/g, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");

    const res = await fetch(oauthUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: `${unsigned}.${signature}`
        }),
        signal: AbortSignal.timeout(10000)
    });

    if (!res.ok) {
        const body = await res.text().catch(() => "");
        const err = new Error(`Failed to obtain FCM access token (${res.status}): ${body || res.statusText}`);
        err.statusCode = 502;
        throw err;
    }

    const data = await res.json();
    if (!data.access_token) {
        const err = new Error("Google OAuth2 response did not include an access_token");
        err.statusCode = 502;
        throw err;
    }

    const expiresInMs = Math.max(120, Number(data.expires_in) || 3600) * 1000;
    tokenCache.set(cacheKey, {
        accessToken: data.access_token,
        expiresAt: Date.now() + expiresInMs
    });

    return data.access_token;
}

async function sendFcmNotification({ token, title, body, imageUrl, data, projectId, accessToken }) {
    const apiBase = (process.env.FCM_API_BASE_URL || "https://fcm.googleapis.com").replace(/\/+$/, "");
    const endpoint = `${apiBase}/v1/projects/${projectId}/messages:send`;
    const notification = { title, body };
    if (imageUrl) notification.image = imageUrl;

    const message = { token, notification };
    if (data && typeof data === "object") {
        // FCM HTTP v1 requires all data payload values to be strings
        message.data = Object.fromEntries(
            Object.entries(data)
                .filter(([, value]) => value !== undefined && value !== null)
                .map(([key, value]) => [key, String(value)])
        );
    }

    const res = await fetch(endpoint, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${accessToken}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({ message }),
        signal: AbortSignal.timeout(10000)
    });

    if (!res.ok) {
        const errText = await res.text().catch(() => "");
        const err = new Error(`FCM send failed (${res.status}): ${errText || res.statusText}`);
        err.statusCode = res.status;
        err.unregistered = res.status === 404 || errText.includes("UNREGISTERED");
        throw err;
    }
    return res.json();
}

/**
 * Best-effort FCM delivery for a single user. Returns cleanly without throwing when
 * FCM credentials are unconfigured or the user has not registered a device token.
 */
async function sendPushToUser({ userId, title, body, data }) {
    if (!userId) {
        return { sent: false, reason: "missing_user_id" };
    }

    let deviceToken;
    try {
        const tokenRes = await db.query(
            "SELECT fcm_token FROM device_tokens WHERE user_id = $1 LIMIT 1",
            [userId]
        );
        deviceToken = tokenRes.rows[0]?.fcm_token || null;
    } catch (err) {
        return { sent: false, reason: "device_token_lookup_failed", error: err.message };
    }

    if (!deviceToken) {
        return { sent: false, reason: "no_device_token" };
    }

    let serviceAccount;
    try {
        serviceAccount = await getFcmServiceAccount();
    } catch (err) {
        return { sent: false, reason: "fcm_not_configured", error: err.message };
    }

    try {
        const accessToken = await getFcmAccessToken(serviceAccount);
        const fcmRes = await sendFcmNotification({
            token: deviceToken,
            title,
            body,
            data,
            projectId: serviceAccount.project_id,
            accessToken
        });
        await NotificationModel.logNotification({
            recipient_user_id: userId,
            channel: "push",
            title,
            body,
            delivery_status: "sent",
            provider_response_id: fcmRes?.name || null,
            metadata: data || null
        }).catch(() => {});
        return { sent: true, message_id: fcmRes?.name || null };
    } catch (err) {
        if (err.unregistered) {
            await db.query("DELETE FROM device_tokens WHERE user_id = $1 AND fcm_token = $2", [userId, deviceToken]).catch(() => {});
        }
        await NotificationModel.logNotification({
            recipient_user_id: userId,
            channel: "push",
            title,
            body,
            delivery_status: "failed",
            metadata: { ...(data || {}), error: err.message }
        }).catch(() => {});
        return { sent: false, reason: "fcm_send_failed", error: err.message };
    }
}

module.exports = {
    clearFcmTokenCache,
    getFcmServiceAccount,
    getFcmAccessToken,
    sendFcmNotification,
    sendPushToUser
};
