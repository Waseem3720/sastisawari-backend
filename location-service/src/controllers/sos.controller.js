const db = require("../config/db");
const SOSModel = require("../models/sos.model");
const NotificationModel = require("../models/notification.model");
const { decryptSecret } = require("../utils/secretCrypto");
const {
    fetchRideContext,
    fetchSosDispatchContext,
    assertRideParticipant,
    isValidUuid,
    normalizeUuid
} = require("../utils/rideContext");
const { success, error } = require("../utils/response");

const titleStatus = (value) => String(value || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
const enumStatus = (value) => String(value || "").trim().toLowerCase().replace(/\s+/g, "_");

async function loadSosProviders() {
    const [sosRes, telRes] = await Promise.all([
        db.query("SELECT * FROM sos_settings ORDER BY updated_at DESC LIMIT 1").catch(() => ({ rows: [] })),
        db.query(
            "SELECT provider, provider_account_sid, provider_auth_token, virtual_proxy_phone, COALESCE(is_active, TRUE) AS is_active FROM telephony_settings WHERE provider = 'twilio' ORDER BY updated_at DESC LIMIT 1"
        ).catch(() => ({ rows: [] }))
    ]);
    const rawSos = sosRes.rows[0] || null;
    const rawTel = telRes.rows[0] || null;

    const sosSid = String(rawSos?.twilio_account_sid || "").trim();
    const sosToken = decryptSecret(rawSos?.twilio_auth_token);
    const telSid = rawTel && rawTel.is_active !== false ? String(rawTel.provider_account_sid || "").trim() : "";
    const telToken = rawTel && rawTel.is_active !== false ? decryptSecret(rawTel.provider_auth_token) : "";

    return {
        isActive: rawSos ? rawSos.is_active !== false : true,
        accountSid: sosSid || telSid,
        authToken: sosToken || telToken,
        twilioFrom: String(rawSos?.twilio_from_number || rawTel?.virtual_proxy_phone || "").trim()
    };
}

async function dispatchEmergencyContactAlerts({ alert, callerUserId, sosType }) {
    let context;
    try {
        context = await fetchSosDispatchContext(callerUserId);
    } catch (err) {
        console.warn(`[SOS DISPATCH] Contact lookup unavailable for ${callerUserId}:`, err.message);
        return { attempted: 0, sent: 0, queued: 0, failed: 0, error: err.message };
    }

    const contacts = context.emergency_contacts || [];
    if (!contacts.length) {
        return { attempted: 0, sent: 0, queued: 0, failed: 0 };
    }

    const callerName = context.user?.full_name || context.user?.phone_number || "SastiSawari User";
    const bodyText = `EMERGENCY SOS (${sosType.toUpperCase()}): ${callerName} needs help. Live location: ${alert.google_maps_url}`;
    const { isActive, accountSid, authToken, twilioFrom } = await loadSosProviders();

    if (!isActive) {
        return {
            attempted: contacts.length,
            sent: 0,
            queued: 0,
            failed: contacts.length,
            error: "SOS notification dispatch is disabled in Dashboard Settings"
        };
    }

    const twilioConfigured = Boolean(accountSid && authToken && twilioFrom);
    const smsBase = (process.env.TWILIO_API_BASE_URL || "https://api.twilio.com").replace(/\/+$/, "");
    const authHeader = twilioConfigured
        ? `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`
        : "";

    let sent = 0;
    const queued = 0;
    let failed = 0;

    for (const contact of contacts) {
        let deliveryStatus = "failed";
        let providerResponseId = null;
        let dispatchError = null;

        if (twilioConfigured) {
            try {
                const smsRes = await fetch(`${smsBase}/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`, {
                    method: "POST",
                    headers: {
                        "Authorization": authHeader,
                        "Content-Type": "application/x-www-form-urlencoded"
                    },
                    body: new URLSearchParams({
                        To: contact.phone_number,
                        From: twilioFrom,
                        Body: bodyText
                    }),
                    signal: AbortSignal.timeout(8000)
                });
                const smsJson = await smsRes.json().catch(() => ({}));
                if (!smsRes.ok) {
                    throw new Error(`Twilio SMS ${smsRes.status}: ${smsJson?.message || smsRes.statusText}`);
                }
                deliveryStatus = "sent";
                providerResponseId = smsJson?.sid || null;
                sent += 1;
            } catch (err) {
                deliveryStatus = "failed";
                dispatchError = err.message;
                failed += 1;
            }
        } else {
            deliveryStatus = "failed";
            dispatchError = "Twilio SMS credentials (Account SID, Auth Token, Sender Number) are not configured in Dashboard SOS Settings";
            failed += 1;
        }

        await NotificationModel.logNotification({
            recipient_user_id: callerUserId,
            channel: "sms",
            title: "Emergency Contact SOS Alert",
            body: bodyText,
            delivery_status: deliveryStatus,
            provider_response_id: providerResponseId,
            metadata: {
                sos_alert_id: alert.id,
                booking_id: alert.booking_id,
                contact_id: contact.id,
                contact_name: contact.contact_name,
                contact_phone: contact.phone_number,
                google_maps_url: alert.google_maps_url,
                ...(dispatchError && { error: dispatchError })
            }
        }).catch(() => {});
    }

    return { attempted: contacts.length, sent, queued, failed };
}

const SOSController = {
    // POST /api/v1/safety/sos (Trigger High-Priority SOS Emergency)
    async triggerSOS(req, res) {
        try {
            const { booking_id, sos_type, latitude, longitude } = req.body;

            const lat = Number(latitude);
            const lng = Number(longitude);
            if (!booking_id || !Number.isFinite(lat) || !Number.isFinite(lng)) {
                return error(res, "booking_id, numeric latitude, and numeric longitude are required", 400);
            }

            const validTypes = ["medical", "crime_harassment", "accident", "vehicle_breakdown"];
            if (!sos_type || !validTypes.includes(sos_type)) {
                return error(res, `Invalid sos_type. Allowed: ${validTypes.join(", ")}`, 400);
            }

            const normalizedBookingId = normalizeUuid(booking_id);
            if (!isValidUuid(normalizedBookingId)) {
                return error(res, "Valid booking_id UUID is required", 400);
            }
            const context = await fetchRideContext(normalizedBookingId);
            const { isDriver } = assertRideParticipant(context, req.user.id);

            const callerRole = isDriver ? "driver" : "passenger";

            const alert = await SOSModel.createAlert({
                booking_id: normalizedBookingId,
                caller_user_id: normalizeUuid(req.user.id),
                caller_role: callerRole,
                sos_type,
                latitude: lat,
                longitude: lng
            });

            console.warn(`[EMERGENCY SOS ALERT] ID: ${alert.id} | Booking: ${normalizedBookingId} | Location: ${alert.google_maps_url}`);

            const emergencyContactsResult = await dispatchEmergencyContactAlerts({
                alert,
                callerUserId: normalizeUuid(req.user.id),
                sosType: sos_type
            });

            const io = req.app.get("io");
            if (io) {
                io.to("admin_sos_channel").emit("new_sos_alert", {
                    ...alert,
                    emergency_contacts_notified: emergencyContactsResult,
                    status: titleStatus(alert.status)
                });
            }

            return success(res, "EMERGENCY SOS ALERT ACTIVATED! Safety center notified. Police 15 coordination link dispatched.", {
                ...alert,
                emergency_contacts_notified: emergencyContactsResult
            }, 201);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // GET /api/v1/admin/sos/alerts
    async adminListAlerts(req, res) {
        try {
            const { status, limit, offset } = req.query;
            const alerts = await SOSModel.getActiveAlertsAdmin({
                status,
                limit: parseInt(limit, 10) || 20,
                offset: parseInt(offset, 10) || 0
            });
            return success(res, "SOS emergency alerts retrieved", alerts.map((alert) => ({ ...alert, status: titleStatus(alert.status) })));
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // PUT /api/v1/admin/sos/alerts/:id/status
    async adminUpdateAlertStatus(req, res) {
        try {
            const alertId = req.params.id;
            const { status, police_notified, resolution_notes } = req.body;

            const normalized = enumStatus(status);
            const updated = await SOSModel.updateAlertStatus(alertId, {
                status: normalized,
                police_notified: Boolean(police_notified),
                resolution_notes,
                adminId: req.admin ? req.admin.id : null
            });

            return success(res, `SOS alert marked as ${status}`, updated ? { ...updated, status: titleStatus(updated.status) } : updated);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = SOSController;
