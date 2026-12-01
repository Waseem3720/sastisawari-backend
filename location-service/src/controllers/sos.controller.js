const SOSModel = require("../models/sos.model");
const { success, error } = require("../utils/response");

const titleStatus = (value) => String(value || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
const enumStatus = (value) => String(value || "").trim().toLowerCase().replace(/\s+/g, "_");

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

            const callerRole = req.user.primary_role === "driver" ? "driver" : "passenger";

            const alert = await SOSModel.createAlert({
                booking_id,
                caller_user_id: req.user.id,
                caller_role: callerRole,
                sos_type,
                latitude: lat,
                longitude: lng
            });

            console.warn(`[EMERGENCY SOS ALERT] ID: ${alert.id} | Booking: ${booking_id} | Location: ${alert.google_maps_url}`);

            const io = req.app.get("io");
            if (io) {
                io.to("admin_sos_channel").emit("new_sos_alert", {
                    ...alert,
                    status: titleStatus(alert.status)
                });
            }

            return success(res, "EMERGENCY SOS ALERT ACTIVATED! Safety center notified. Police 15 coordination link dispatched.", alert, 201);
        } catch (err) {
            return error(res, err.message, 500);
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
