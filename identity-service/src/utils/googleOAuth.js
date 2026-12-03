const crypto = require("crypto");
const { loadDecryptedSetting } = require("./providerSettings");

const GOOGLE_GENERAL_KEY = "sasti-sawari-general-settings";
const jwksCache = { keysByKid: new Map(), expiresAt: 0, url: "" };

function getAllowedClientIds(settings) {
    return [
        settings?.clientId,
        settings?.androidClientId,
        settings?.iosClientId
    ]
        .map((v) => String(v || "").trim())
        .filter(Boolean);
}

function parseMaxAgeSeconds(cacheControl) {
    const match = String(cacheControl || "").match(/max-age=(\d+)/i);
    return match ? Math.max(60, parseInt(match[1], 10)) : 300;
}

async function fetchGoogleJwks(forceRefresh = false) {
    const certsUrl = (process.env.GOOGLE_OAUTH_CERTS_URL || "https://www.googleapis.com/oauth2/v3/certs").trim();
    if (!forceRefresh && jwksCache.url === certsUrl && jwksCache.expiresAt > Date.now() && jwksCache.keysByKid.size > 0) {
        return jwksCache.keysByKid;
    }

    const res = await fetch(certsUrl, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) {
        const err = new Error(`Failed to fetch Google OAuth certificates (${res.status})`);
        err.statusCode = 502;
        throw err;
    }

    const data = await res.json();
    const keys = Array.isArray(data?.keys) ? data.keys : [];
    const nextMap = new Map();
    for (const jwk of keys) {
        if (jwk && jwk.kid) {
            nextMap.set(jwk.kid, jwk);
        }
    }
    if (!nextMap.size) {
        const err = new Error("Google OAuth certificate endpoint returned no signing keys");
        err.statusCode = 502;
        throw err;
    }

    const ttlSec = parseMaxAgeSeconds(res.headers.get("cache-control"));
    jwksCache.keysByKid = nextMap;
    jwksCache.expiresAt = Date.now() + ttlSec * 1000;
    jwksCache.url = certsUrl;
    return nextMap;
}

function decodeJwtSegment(segment) {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

async function verifyGoogleIdToken(idToken, allowedClientIds) {
    const parts = String(idToken || "").trim().split(".");
    if (parts.length !== 3) {
        const err = new Error("Invalid Google ID token format");
        err.statusCode = 401;
        throw err;
    }

    const [encodedHeader, encodedPayload, encodedSig] = parts;
    let header;
    let payload;
    try {
        header = decodeJwtSegment(encodedHeader);
        payload = decodeJwtSegment(encodedPayload);
    } catch {
        const err = new Error("Malformed Google ID token encoding");
        err.statusCode = 401;
        throw err;
    }

    if (header.alg !== "RS256" || !header.kid) {
        const err = new Error("Unsupported Google ID token signature algorithm");
        err.statusCode = 401;
        throw err;
    }

    let jwks = await fetchGoogleJwks(false);
    let jwk = jwks.get(header.kid);
    if (!jwk) {
        jwks = await fetchGoogleJwks(true);
        jwk = jwks.get(header.kid);
    }
    if (!jwk) {
        const err = new Error("Google ID token signing key not recognized");
        err.statusCode = 401;
        throw err;
    }

    const publicKey = crypto.createPublicKey({ key: jwk, format: "jwk" });
    const verified = crypto.verify(
        "RSA-SHA256",
        Buffer.from(`${encodedHeader}.${encodedPayload}`),
        publicKey,
        Buffer.from(encodedSig, "base64url")
    );
    if (!verified) {
        const err = new Error("Invalid Google ID token signature");
        err.statusCode = 401;
        throw err;
    }

    const iss = String(payload.iss || "");
    if (!["https://accounts.google.com", "accounts.google.com"].includes(iss)) {
        const err = new Error("Untrusted Google ID token issuer");
        err.statusCode = 401;
        throw err;
    }

    if (!payload.exp || Number(payload.exp) * 1000 <= Date.now()) {
        const err = new Error("Google ID token has expired");
        err.statusCode = 401;
        throw err;
    }

    const aud = String(payload.aud || "");
    if (!allowedClientIds.includes(aud)) {
        const err = new Error("Google ID token audience does not match configured Google Client ID");
        err.statusCode = 401;
        throw err;
    }

    if (!payload.sub || !payload.email || payload.email_verified !== true) {
        const err = new Error("Google account must have a verified email address");
        err.statusCode = 401;
        throw err;
    }

    return {
        sub: String(payload.sub),
        email: String(payload.email).trim().toLowerCase(),
        email_verified: true,
        name: payload.name ? String(payload.name).trim() : null,
        picture: payload.picture ? String(payload.picture).trim() : null
    };
}

async function exchangeGoogleAuthCode({ code, redirectUri, settings }) {
    const clientId = String(settings.clientId || "").trim();
    const clientSecret = String(settings.clientSecret || "").trim();
    if (!clientId || !clientSecret) {
        const err = new Error("Google OAuth Client ID and Client Secret must be configured in Dashboard Settings for authorization code exchange");
        err.statusCode = 503;
        throw err;
    }

    const configuredRedirect = String(settings.redirectUri || "").trim();
    const effectiveRedirect = String(redirectUri || configuredRedirect).trim();
    if (!effectiveRedirect) {
        const err = new Error("redirect_uri is required for Google OAuth code exchange");
        err.statusCode = 400;
        throw err;
    }
    if (configuredRedirect && configuredRedirect !== effectiveRedirect) {
        const err = new Error("redirect_uri does not match authorized Redirect URI configured in Dashboard Settings");
        err.statusCode = 400;
        throw err;
    }

    const tokenUrl = (process.env.GOOGLE_OAUTH_TOKEN_URL || "https://oauth2.googleapis.com/token").trim();
    const res = await fetch(tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            code: String(code),
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uri: effectiveRedirect,
            grant_type: "authorization_code"
        }),
        signal: AbortSignal.timeout(8000)
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.id_token) {
        const msg = data?.error_description || data?.error || res.statusText;
        const err = new Error(`Google OAuth token exchange failed: ${msg}`);
        err.statusCode = res.status >= 400 && res.status < 500 ? 401 : 502;
        throw err;
    }

    return data.id_token;
}

async function getGoogleOAuthSettings({ requireEnabled = true } = {}) {
    const settings = await loadDecryptedSetting(GOOGLE_GENERAL_KEY);
    if (!settings || !String(settings.clientId || "").trim()) {
        const err = new Error("Google Sign-In is not configured in Dashboard General Settings");
        err.statusCode = 503;
        throw err;
    }
    if (requireEnabled && settings.googleEnabled === false) {
        const err = new Error("Google Sign-In is currently disabled in Dashboard Settings");
        err.statusCode = 503;
        throw err;
    }
    return settings;
}

async function authenticateGoogleCredential({ id_token, code, redirect_uri }) {
    const settings = await getGoogleOAuthSettings({ requireEnabled: true });
    const allowedClientIds = getAllowedClientIds(settings);

    const tokenToVerify = id_token
        ? String(id_token).trim()
        : await exchangeGoogleAuthCode({ code, redirectUri: redirect_uri, settings });

    return verifyGoogleIdToken(tokenToVerify, allowedClientIds);
}

module.exports = {
    GOOGLE_GENERAL_KEY,
    getAllowedClientIds,
    fetchGoogleJwks,
    verifyGoogleIdToken,
    getGoogleOAuthSettings,
    authenticateGoogleCredential
};
