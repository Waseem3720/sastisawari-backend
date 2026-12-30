const db = require("../config/db");
const LocationModel = require("../models/location.model");
const NotificationModel = require("../models/notification.model");
const { getFcmServiceAccount, getFcmAccessToken, sendFcmNotification } = require("../utils/fcm");
const {
    normalizeUuid,
    fetchOnlineDriversIdentityContext,
    fetchActiveRidesForDrivers
} = require("../utils/rideContext");
const { success, error } = require("../utils/response");

function normalizeAudience(raw) {
    const val = String(raw || "").trim().toLowerCase();
    if (val === "customer" || val === "passenger") return "customer";
    if (val === "driver") return "driver";
    if (val === "all") return "all";
    return null;
}

function formatAudienceLabel(audience) {
    if (audience === "customer") return "Customer";
    if (audience === "driver") return "Driver";
    return "All";
}

async function dispatchCampaign({ title, description, audience, imageUrl }) {
    const serviceAccount = await getFcmServiceAccount();

    let tokenQuery = "SELECT user_id, fcm_token FROM device_tokens";
    const params = [];
    if (audience === "customer") {
        params.push("passenger");
        tokenQuery += " WHERE role = $1";
    } else if (audience === "driver") {
        params.push("driver");
        tokenQuery += " WHERE role = $1";
    }

    const tokenRes = await db.query(tokenQuery, params);
    const recipients = tokenRes.rows;

    if (!recipients.length) {
        return { delivered: 0, total: 0 };
    }

    const accessToken = await getFcmAccessToken(serviceAccount);
    let delivered = 0;

    for (const recipient of recipients) {
        try {
            const fcmRes = await sendFcmNotification({
                token: recipient.fcm_token,
                title,
                body: description,
                imageUrl,
                projectId: serviceAccount.project_id,
                accessToken
            });
            delivered += 1;
            await NotificationModel.logNotification({
                recipient_user_id: recipient.user_id,
                channel: "push",
                title,
                body: description,
                delivery_status: "sent",
                provider_response_id: fcmRes?.name || null
            });
        } catch (sendErr) {
            if (sendErr.unregistered) {
                await db.query("DELETE FROM device_tokens WHERE user_id = $1 AND fcm_token = $2", [recipient.user_id, recipient.fcm_token]).catch(() => {});
            }
            await NotificationModel.logNotification({
                recipient_user_id: recipient.user_id,
                channel: "push",
                title,
                body: description,
                delivery_status: "failed",
                metadata: { error: sendErr.message }
            });
        }
    }

    return { delivered, total: recipients.length };
}

const AdminLocationController = {
    // GET /api/v1/admin/drivers/online-map (Live map of all active online drivers)
    async getOnlineMap(req, res) {
        try {
            const onlineDrivers = await LocationModel.getOnlineDriversMap();
            if (!onlineDrivers.length) {
                return success(res, "Live online driver locations retrieved", []);
            }

            const driverUserIds = onlineDrivers.map((row) => row.driver_user_id).filter(Boolean);
            const currentRideIds = onlineDrivers.map((row) => row.current_ride_id).filter(Boolean);

            const [identityMap, rideContext] = await Promise.all([
                fetchOnlineDriversIdentityContext(driverUserIds),
                fetchActiveRidesForDrivers(driverUserIds, currentRideIds)
            ]);

            const identityLookupAvailable = identityMap !== null;
            const staleOrOfflineIds = [];
            const enriched = [];

            for (const row of onlineDrivers) {
                const driverKey = normalizeUuid(row.driver_user_id);
                const rideKey = row.current_ride_id ? normalizeUuid(row.current_ride_id) : "";
                const identity = identityLookupAvailable ? (identityMap[driverKey] || null) : null;
                const activeRide = rideContext.by_driver_id[driverKey]
                    || (rideKey ? rideContext.by_ride_id[rideKey] : null)
                    || null;
                const effectiveRideId = activeRide?.id
                    || (!rideContext.available ? (row.current_ride_id || null) : null);
                const isOnActiveRide = Boolean(activeRide || effectiveRideId);

                if (identityLookupAvailable) {
                    const isVerifiedActive = Boolean(
                        identity && identity.status === "active" && identity.is_driver_verified
                    );
                    const isTrulyOnline = isVerifiedActive && (Boolean(identity.is_online) || isOnActiveRide);
                    if (!isTrulyOnline) {
                        staleOrOfflineIds.push(driverKey);
                        continue;
                    }
                }

                enriched.push({
                    ...row,
                    latitude: row.latitude != null ? Number(row.latitude) : null,
                    longitude: row.longitude != null ? Number(row.longitude) : null,
                    current_ride_id: effectiveRideId,
                    driver_profile_id: identity?.driver_profile_id || null,
                    driver_name: identity?.full_name || null,
                    full_name: identity?.full_name || null,
                    avatar_url: identity?.avatar_url || null,
                    rating_avg: identity?.rating_avg ?? null,
                    is_driver_verified: identity ? Boolean(identity.is_driver_verified) : null,
                    vehicle: identity?.vehicle || null,
                    is_on_active_ride: isOnActiveRide,
                    availability_status: isOnActiveRide ? "on_ride" : "available",
                    active_ride: activeRide
                });
            }

            if (staleOrOfflineIds.length) {
                void LocationModel.markDriversOffline(staleOrOfflineIds).catch(() => {});
            }

            return success(res, "Live online driver locations retrieved", enriched);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/admin/notifications/push
    async broadcastPush(req, res) {
        try {
            const { title, description, target_audience, type, image_url } = req.body || {};
            const audience = normalizeAudience(target_audience || type);

            if (!title || !description || !audience) {
                return error(res, "title, description, and target_audience (customer/driver/all) are required", 400);
            }

            if (!req.admin || !req.admin.id) {
                return error(res, "Admin authentication required", 401);
            }

            const { delivered } = await dispatchCampaign({
                title: String(title).trim(),
                description: String(description).trim(),
                audience,
                imageUrl: image_url || null
            });

            const campaign = await NotificationModel.createPushCampaign({
                title: String(title).trim(),
                description: String(description).trim(),
                target_audience: audience,
                image_url: image_url || null,
                sent_by_admin_id: req.admin.id,
                recipient_count: delivered
            });

            return success(res, "Push notification broadcast completed", {
                ...campaign,
                type: formatAudienceLabel(campaign.target_audience)
            }, 201);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // POST /api/v1/admin/notifications/push/:id/resend
    async resendPush(req, res) {
        try {
            const existing = await db.query("SELECT * FROM push_campaigns WHERE id = $1", [req.params.id]);
            const row = existing.rows[0];
            if (!row) return error(res, "Push campaign not found", 404);

            const { delivered } = await dispatchCampaign({
                title: row.title,
                description: row.description,
                audience: row.target_audience,
                imageUrl: row.image_url || null
            });

            const updated = await db.query(
                "UPDATE push_campaigns SET recipient_count = $2 WHERE id = $1 RETURNING *",
                [row.id, delivered]
            );

            return success(res, "Push notification resent", {
                ...updated.rows[0],
                type: formatAudienceLabel(updated.rows[0].target_audience)
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // GET /api/v1/admin/settings/email-templates
    async getEmailTemplates(req, res) {
        try {
            const templates = await NotificationModel.getEmailTemplates();
            return success(res, "Email templates retrieved", templates);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = AdminLocationController;
