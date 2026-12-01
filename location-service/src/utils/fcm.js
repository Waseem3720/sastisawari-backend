const crypto = require("crypto");
const db = require("../config/db");

function base64Url(input) {
    return Buffer.from(input)
        .toString("base64")
        .replace(/=/g, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
}

async function getFcmServiceAccount() {
    const res = await db.query(
        "SELECT service_account_json FROM fcm_settings ORDER BY updated_at DESC LIMIT 1"
    );
    const sa = res.rows[0] ? res.rows[0].service_account_json : null;
    if (!sa || !sa.project_id || !sa.client_email || !sa.private_key) {
        const err = new Error("FCM service account credentials are not configured in Dashboard General Settings.");
        err.statusCode = 503;
        throw err;
    }
    return sa;
}

async function getFcmAccessToken(serviceAccount) {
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

    const res = await fetch("https://oauth2.googleapis.com/token", {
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
    return data.access_token;
}

async function sendFcmNotification({ token, title, body, imageUrl, projectId, accessToken }) {
    const endpoint = `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;
    const notification = { title, body };
    if (imageUrl) notification.image = imageUrl;

    const res = await fetch(endpoint, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${accessToken}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({
            message: {
                token,
                notification
            }
        }),
        signal: AbortSignal.timeout(10000)
    });

    if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`FCM send failed (${res.status}): ${errText || res.statusText}`);
    }
    return res.json();
}

module.exports = {
    getFcmServiceAccount,
    getFcmAccessToken,
    sendFcmNotification
};
