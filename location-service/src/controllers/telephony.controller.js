const crypto = require("crypto");
const db = require("../config/db");
const TelephonyModel = require("../models/telephony.model");
const { fetchRideContext, assertRideParticipant, isValidUuid, normalizeUuid } = require("../utils/rideContext");
const { decryptSecret } = require("../utils/secretCrypto");
const { success, error } = require("../utils/response");

const CALLABLE_RIDE_STATUSES = new Set(["accepted", "arrived", "ongoing"]);

function verifyTwilioSignature(req, authToken) {
    const provided = req.headers["x-twilio-signature"];
    if (!provided || !authToken) return false;

    const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
    const host = String(req.headers["x-forwarded-host"] || req.get("host") || "").split(",")[0].trim();
    const candidateBase = process.env.PUBLIC_WEBHOOK_BASE_URL
        ? String(process.env.PUBLIC_WEBHOOK_BASE_URL).trim().replace(/\/+$/, "")
        : `${proto}://${host}`;
    const fullUrl = `${candidateBase}${req.originalUrl}`;

    const params = req.body && typeof req.body === "object" ? req.body : {};
    const sorted = Object.keys(params)
        .sort()
        .reduce((acc, k) => acc + k + String(params[k] ?? ""), fullUrl);

    const expected = crypto.createHmac("sha1", authToken).update(sorted, "utf8").digest("base64");
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(String(provided).trim(), "utf8");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function verifyCustomTelephonySignature(req, secret) {
    const provided = req.headers["x-telephony-signature"];
    if (!provided || !secret) return false;
    const payload = `${String(req.body?.From || req.body?.from || "")}:${String(req.body?.To || req.body?.to || "")}`;
    const expected = crypto.createHmac("sha256", secret).update(payload).digest("hex");
    const a = Buffer.from(expected.toLowerCase(), "utf8");
    const b = Buffer.from(String(provided).trim().toLowerCase(), "utf8");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function fitPhoneColumn(value, fallback) {
    const normalized = String(value || fallback).trim();
    return normalized.slice(0, 15);
}

function escapeXml(str) {
    return String(str || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");
}

async function provisionProviderSession({ settings, rideId, proxyPhone, passengerPhone, driverPhone, expiresAt }) {
    const provider = String(settings.provider || "proxy_did").toLowerCase();
    if (provider === "proxy_did") {
        return { providerSessionId: null, proxyPhone };
    }

    if (provider === "twilio") {
        const accountSid = String(settings.provider_account_sid || "").trim();
        const authToken = String(settings.provider_auth_token || "").trim();
        const serviceSid = String(settings.provider_service_sid || "").trim();
        if (!accountSid || !authToken || !serviceSid) {
            const err = new Error("Twilio Proxy provider credentials (account_sid, auth_token, service_sid) are incomplete in Dashboard Settings");
            err.statusCode = 503;
            throw err;
        }

        const twilioBase = (process.env.TWILIO_PROXY_BASE_URL || "https://proxy.twilio.com").replace(/\/+$/, "");
        const authHeader = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`;

        const sessRes = await fetch(`${twilioBase}/v1/Services/${serviceSid}/Sessions`, {
            method: "POST",
            headers: {
                "Authorization": authHeader,
                "Content-Type": "application/x-www-form-urlencoded"
            },
            body: new URLSearchParams({
                UniqueName: `ride_${rideId}`,
                DateExpiry: expiresAt.toISOString(),
                Mode: "voice-only"
            }),
            signal: AbortSignal.timeout(8000)
        });
        if (!sessRes.ok) {
            const txt = await sessRes.text().catch(() => "");
            const err = new Error(`Twilio Proxy session provisioning failed (${sessRes.status}): ${txt}`);
            err.statusCode = 502;
            throw err;
        }
        const sessJson = await sessRes.json();
        const sessionSid = sessJson.sid;

        for (const [roleLabel, phone] of [["passenger", passengerPhone], ["driver", driverPhone]]) {
            const partRes = await fetch(`${twilioBase}/v1/Services/${serviceSid}/Sessions/${sessionSid}/Participants`, {
                method: "POST",
                headers: {
                    "Authorization": authHeader,
                    "Content-Type": "application/x-www-form-urlencoded"
                },
                body: new URLSearchParams({
                    Identifier: phone,
                    ProxyIdentifier: proxyPhone,
                    FriendlyName: `${roleLabel}_${rideId.slice(0, 8)}`
                }),
                signal: AbortSignal.timeout(8000)
            });
            if (!partRes.ok) {
                const txt = await partRes.text().catch(() => "");
                const err = new Error(`Twilio Proxy participant registration failed (${partRes.status}): ${txt}`);
                err.statusCode = 502;
                throw err;
            }
        }

        return { providerSessionId: sessionSid, proxyPhone };
    }

    if (provider === "webhook") {
        const webhookUrl = String(settings.provider_webhook_url || "").trim();
        if (!webhookUrl) {
            const err = new Error("Telephony provider webhook URL is not configured in Dashboard Settings");
            err.statusCode = 503;
            throw err;
        }
        const headers = { "Content-Type": "application/json" };
        if (settings.provider_auth_token) {
            headers.Authorization = `Bearer ${settings.provider_auth_token}`;
        }
        const whRes = await fetch(webhookUrl, {
            method: "POST",
            headers,
            body: JSON.stringify({
                ride_id: rideId,
                virtual_proxy_number: proxyPhone,
                passenger_phone: passengerPhone,
                driver_phone: driverPhone,
                expires_at: expiresAt.toISOString()
            }),
            signal: AbortSignal.timeout(8000)
        });
        if (!whRes.ok) {
            const txt = await whRes.text().catch(() => "");
            const err = new Error(`Telephony carrier webhook failed (${whRes.status}): ${txt}`);
            err.statusCode = 502;
            throw err;
        }
        const whJson = await whRes.json().catch(() => ({}));
        return {
            providerSessionId: whJson?.session_id || whJson?.sid || null,
            proxyPhone: String(whJson?.virtual_proxy_number || proxyPhone).trim()
        };
    }

    return { providerSessionId: null, proxyPhone };
}

const TelephonyController = {
    // GET /api/v1/telephony/masked-session/:rideId (Privacy virtual proxy calling)
    async getMaskedCallSession(req, res) {
        try {
            const rideId = normalizeUuid(req.params.rideId);
            if (!isValidUuid(rideId)) {
                return error(res, "Valid rideId UUID is required", 400);
            }

            const context = await fetchRideContext(rideId);
            const { ride } = assertRideParticipant(context, req.user.id);

            if (!ride.driver_user_id) {
                return error(res, "Masked call session is unavailable before a driver is assigned", 400);
            }
            if (!CALLABLE_RIDE_STATUSES.has(ride.status)) {
                return error(res, `Masked calling is unavailable for a ride in '${ride.status}' status`, 400);
            }

            const settingRes = await db.query(
                `SELECT virtual_proxy_phone, COALESCE(provider, 'proxy_did') AS provider,
                        provider_account_sid, provider_auth_token, provider_service_sid, provider_webhook_url,
                        COALESCE(is_active, TRUE) AS is_active
                 FROM telephony_settings ORDER BY updated_at DESC LIMIT 1`
            );
            const rawSettings = settingRes.rows[0] || {};
            if (rawSettings.is_active === false) {
                return error(res, "Masked calling telephony provider is disabled in Dashboard Settings", 503);
            }
            const settings = {
                ...rawSettings,
                provider_auth_token: decryptSecret(rawSettings.provider_auth_token)
            };
            const proxyPhone = String(settings.virtual_proxy_phone || "").trim();
            if (!proxyPhone) {
                return error(res, "Virtual proxy phone is not configured in Dashboard Settings", 503);
            }

            const passengerPhone = fitPhoneColumn(context.passenger?.phone_number, "PASSENGER");
            const driverPhone = fitPhoneColumn(context.driver?.phone_number, "DRIVER");

            let session = await TelephonyModel.getMaskedSession(rideId);
            if (!session || session.virtual_proxy_number !== proxyPhone) {
                const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
                const provisioned = await provisionProviderSession({
                    settings,
                    rideId,
                    proxyPhone,
                    passengerPhone,
                    driverPhone,
                    expiresAt
                });

                session = await TelephonyModel.createMaskedSession({
                    ride_id: rideId,
                    virtual_proxy_number: provisioned.proxyPhone,
                    passenger_phone: passengerPhone,
                    driver_phone: driverPhone,
                    provider_session_id: provisioned.providerSessionId,
                    expires_at: expiresAt
                });
            }

            return success(res, "Masked call session ready. Dial virtual proxy number.", {
                virtual_proxy_number: session.virtual_proxy_number,
                provider: settings.provider || "proxy_did",
                provider_session_id: session.provider_session_id || null,
                expires_at: session.expires_at,
                info: "Your personal mobile number will remain hidden during this call."
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // POST /api/v1/telephony/voice-webhook (Inbound SIP/Twilio carrier call routing webhook)
    async handleVoiceWebhook(req, res) {
        try {
            const cfgRes = await db.query(
                `SELECT COALESCE(provider, 'proxy_did') AS provider, provider_auth_token, COALESCE(is_active, TRUE) AS is_active
                 FROM telephony_settings ORDER BY updated_at DESC LIMIT 1`
            );
            const cfg = cfgRes.rows[0];
            if (cfg) {
                if (cfg.is_active === false) {
                    res.type("application/xml");
                    return res.status(503).send("<Response><Reject reason=\"busy\"/></Response>");
                }
                const authToken = decryptSecret(cfg.provider_auth_token);
                if (cfg.provider === "twilio" && authToken && !verifyTwilioSignature(req, authToken)) {
                    res.type("application/xml");
                    return res.status(403).send("<Response><Reject reason=\"rejected\"/></Response>");
                }
                if (cfg.provider === "webhook" && authToken && !verifyCustomTelephonySignature(req, authToken)) {
                    res.type("application/xml");
                    return res.status(403).send("<Response><Reject reason=\"rejected\"/></Response>");
                }
            }

            const payload = req.body || {};
            const fromNumber = String(payload.From || payload.from || "").trim();
            const toNumber = String(payload.To || payload.to || "").trim();

            if (!fromNumber || !toNumber) {
                res.type("application/xml");
                return res.status(400).send("<Response><Reject reason=\"rejected\"/></Response>");
            }

            const session = await TelephonyModel.findActiveSessionForVoiceBridge(toNumber, fromNumber);
            if (!session) {
                res.type("application/xml");
                return res.status(200).send("<Response><Reject reason=\"busy\"/></Response>");
            }

            const counterparty = fromNumber === session.passenger_phone
                ? session.driver_phone
                : session.passenger_phone;

            res.type("application/xml");
            return res.status(200).send(
                `<Response><Dial callerId="${escapeXml(session.virtual_proxy_number)}"><Number>${escapeXml(counterparty)}</Number></Dial></Response>`
            );
        } catch (err) {
            res.type("application/xml");
            return res.status(500).send("<Response><Reject reason=\"busy\"/></Response>");
        }
    }
};

module.exports = TelephonyController;
