const db = require("../config/db");
const TelephonyModel = require("../models/telephony.model");
const { success, error } = require("../utils/response");

const TelephonyController = {
    // GET /api/v1/telephony/masked-session/:rideId (Privacy virtual proxy calling)
    async getMaskedCallSession(req, res) {
        try {
            const rideId = req.params.rideId;
            let session = await TelephonyModel.getMaskedSession(rideId);

            if (!session) {
                const settingRes = await db.query(
                    "SELECT virtual_proxy_phone FROM telephony_settings ORDER BY updated_at DESC LIMIT 1"
                );
                const proxyPhone = String(settingRes.rows[0]?.virtual_proxy_phone || "").trim();
                if (!proxyPhone) {
                    return error(res, "Virtual proxy phone is not configured in Dashboard Settings", 503);
                }

                // Initialize session with 2-hour TTL
                const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);

                session = await TelephonyModel.createMaskedSession({
                    ride_id: rideId,
                    virtual_proxy_number: proxyPhone,
                    passenger_phone: "MASKED_PASSENGER",
                    driver_phone: "MASKED_DRIVER",
                    expires_at: expiresAt
                });
            }

            return success(res, "Masked call session ready. Dial virtual proxy number.", {
                virtual_proxy_number: session.virtual_proxy_number,
                expires_at: session.expires_at,
                info: "Your personal mobile number will remain hidden during this call."
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = TelephonyController;
