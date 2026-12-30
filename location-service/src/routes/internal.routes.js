const express = require("express");
const router = express.Router();
const db = require("../config/db");
const LocationModel = require("../models/location.model");
const ChatModel = require("../models/chat.model");
const TelephonyModel = require("../models/telephony.model");
const { verifyInternalServiceToken } = require("../utils/jwt");
const { sendPushToUser } = require("../utils/fcm");
const { success, error } = require("../utils/response");
const { markRideTrackingEnded } = require("../sockets/socket.handler");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeId(value) {
    return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function sanitizeEventPayload(payload = {}) {
    if (!payload || typeof payload !== "object") return payload;
    const next = { ...payload };
    if (next.ride && typeof next.ride === "object") {
        const { ride_start_otp, ...safeRide } = next.ride;
        next.ride = safeRide;
    }
    if (next.parcel_details && typeof next.parcel_details === "object") {
        const { confirmation_pin, return_otp, ...safeParcel } = next.parcel_details;
        next.parcel_details = safeParcel;
    }
    return next;
}

function createInternalServiceAuth(allowedServices = ["ride-service"]) {
    const allowed = new Set(allowedServices);
    return (req, res, next) => {
        const authHeader = req.headers.authorization;
        if (!authHeader) {
            return error(res, "Internal service authorization token is required", 401);
        }

        const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : authHeader;
        try {
            const decoded = verifyInternalServiceToken(token);
            if (!decoded || !allowed.has(decoded.internal_service)) {
                return error(res, "Forbidden internal service principal", 403);
            }
            return next();
        } catch {
            return error(res, "Invalid or expired internal service token", 401);
        }
    };
}

const internalServiceAuth = createInternalServiceAuth(["ride-service"]);
const internalDriverSyncAuth = createInternalServiceAuth(["ride-service", "identity-service"]);

router.get("/drivers/:id/location", internalServiceAuth, async (req, res) => {
    try {
        const driverId = normalizeId(req.params.id);
        if (!driverId) return error(res, "Driver ID is required", 400);
        const result = await db.query(
            "SELECT driver_user_id, latitude, longitude, is_online, last_ping_at FROM driver_locations WHERE driver_user_id = $1 LIMIT 1",
            [driverId]
        );
        return success(res, "Driver location retrieved", result.rows[0] || null);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.post("/drivers/:id/online-state", internalDriverSyncAuth, async (req, res) => {
    try {
        const driverId = normalizeId(req.params.id);
        if (!UUID_REGEX.test(driverId)) {
            return error(res, "Valid driver UUID is required", 400);
        }
        const { is_online } = req.body || {};
        if (typeof is_online !== "boolean") {
            return error(res, "is_online boolean flag is required", 400);
        }

        const updated = await LocationModel.setDriverOnlineState(driverId, is_online);
        return success(res, "Driver online state synced", {
            updated: Boolean(updated),
            location: updated
        });
    } catch (err) {
        return error(res, err.message, 500);
    }
});

function buildPushContent(eventType, rideId, payload) {
    if (eventType === "new_ride_offer") {
        const fare = payload?.offer?.offered_fare;
        return {
            title: "New Ride Offer",
            body: fare ? `A captain offered Rs ${fare} for your ride.` : "A captain submitted a new ride offer.",
            data: { event_type: eventType, ride_id: rideId, offer_id: payload?.offer?.id }
        };
    }

    const fare = payload?.accepted_offer?.offered_fare || payload?.ride?.agreed_fare;
    return {
        title: "Offer Accepted",
        body: fare ? `Your Rs ${fare} offer was accepted! Head to pickup.` : "Your ride offer was accepted!",
        data: { event_type: eventType, ride_id: rideId, offer_id: payload?.accepted_offer?.id }
    };
}

// POST /internal/events/ride-offer — internal bridge only (not exposed via api-gateway)
router.post("/events/ride-offer", internalServiceAuth, async (req, res) => {
    const { event_type, ride_id, passenger_user_id, driver_user_id, payload = {} } = req.body || {};

    const rideId = normalizeId(ride_id);
    const passengerId = normalizeId(passenger_user_id);
    const driverId = normalizeId(driver_user_id);

    if (!rideId || !["new_ride_offer", "ride_offer_accepted"].includes(event_type)) {
        return error(res, "Valid event_type and ride_id are required", 400);
    }

    const io = req.app.get("io");
    const targetRooms = [`ride_${rideId}`];
    if (passengerId) targetRooms.push(`user_${passengerId}`);
    if (event_type === "ride_offer_accepted" && driverId) {
        targetRooms.push(`user_${driverId}`);
    }

    if (io) {
        let emitter = io;
        for (const room of targetRooms) {
            emitter = emitter.to(room);
        }
        emitter.emit(event_type, { ride_id: rideId, ...sanitizeEventPayload(payload) });
    }

    const fcmRecipientId = event_type === "new_ride_offer" ? passengerId : driverId;
    const fcmResult = fcmRecipientId
        ? await sendPushToUser({ userId: fcmRecipientId, ...buildPushContent(event_type, rideId, payload) })
        : { sent: false, reason: "no_target_user" };

    return success(res, "Ride offer notification dispatched", { rooms: targetRooms, fcm: fcmResult });
});

const LIFECYCLE_EVENTS = new Set([
    "ride_fare_updated",
    "ride_offer_declined",
    "ride_offer_withdrawn",
    "ride_arrived",
    "ride_started",
    "ride_completed",
    "ride_cancelled",
    "parcel_delivery_failed",
    "parcel_retry_started",
    "parcel_return_initiated",
    "parcel_returned_to_sender"
]);

function buildLifecyclePush(eventType, rideId, payload) {
    switch (eventType) {
    case "ride_offer_declined":
        return {
            title: "Offer Declined",
            body: "The passenger declined your counter-offer.",
            data: { event_type: eventType, ride_id: rideId }
        };
    case "ride_offer_withdrawn":
        return {
            title: "Offer Withdrawn",
            body: "A captain withdrew their counter-offer.",
            data: { event_type: eventType, ride_id: rideId }
        };
    case "ride_arrived":
        return {
            title: "Captain Arrived",
            body: "Your captain has arrived at the pickup location.",
            data: { event_type: eventType, ride_id: rideId }
        };
    case "ride_started":
        return {
            title: "Trip Started",
            body: "Your trip is now underway.",
            data: { event_type: eventType, ride_id: rideId }
        };
    case "ride_completed":
        return {
            title: "Trip Completed",
            body: "Your trip has completed. Rate your experience!",
            data: { event_type: eventType, ride_id: rideId }
        };
    case "ride_cancelled":
        return {
            title: "Ride Cancelled",
            body: `This ride was cancelled${payload?.cancelled_by ? ` by ${payload.cancelled_by}` : ""}.`,
            data: { event_type: eventType, ride_id: rideId }
        };
    case "parcel_delivery_failed":
        return {
            title: "Parcel Delivery Attempt Failed",
            body: payload?.reason ? `Delivery attempt failed: ${payload.reason}` : "A parcel delivery attempt failed.",
            data: { event_type: eventType, ride_id: rideId }
        };
    case "parcel_retry_started":
        return {
            title: "Parcel Retry Scheduled",
            body: "Your courier has started a redelivery attempt.",
            data: { event_type: eventType, ride_id: rideId }
        };
    case "parcel_return_initiated":
        return {
            title: "Parcel Return to Sender",
            body: "Return-to-sender has been initiated for your parcel.",
            data: { event_type: eventType, ride_id: rideId }
        };
    case "parcel_returned_to_sender":
        return {
            title: "Parcel Returned to Sender",
            body: "Your parcel has been safely returned to the sender.",
            data: { event_type: eventType, ride_id: rideId }
        };
    default:
        return null;
    }
}

// POST /internal/events/ride-lifecycle — real-time lifecycle notifications + room/session cleanup
router.post("/events/ride-lifecycle", internalServiceAuth, async (req, res) => {
    const { event_type, ride_id, passenger_user_id, driver_user_id, payload = {} } = req.body || {};
    const rideId = normalizeId(ride_id);
    const passengerId = normalizeId(passenger_user_id);
    const driverId = normalizeId(driver_user_id);

    if (!rideId || !LIFECYCLE_EVENTS.has(event_type)) {
        return error(res, "Valid lifecycle event_type and ride_id are required", 400);
    }

    if (event_type === "ride_completed" || event_type === "ride_cancelled" || event_type === "parcel_returned_to_sender") {
        markRideTrackingEnded(rideId);
        await Promise.allSettled([
            ChatModel.closeRoom(rideId),
            TelephonyModel.expireMaskedSession(rideId),
            db.query(
                "UPDATE driver_locations SET current_ride_id = NULL WHERE current_ride_id = $1",
                [rideId]
            )
        ]);
    }

    const io = req.app.get("io");
    const targetRooms = [`ride_${rideId}`];
    if (passengerId) targetRooms.push(`user_${passengerId}`);
    if (driverId) targetRooms.push(`user_${driverId}`);

    if (io) {
        let emitter = io;
        for (const room of targetRooms) {
            emitter = emitter.to(room);
        }
        emitter.emit(event_type, { ride_id: rideId, ...sanitizeEventPayload(payload) });
    }

    const pushContent = buildLifecyclePush(event_type, rideId, payload);
    const pushTargets = [];
    if (pushContent) {
        if (event_type === "ride_offer_declined" && driverId) pushTargets.push(driverId);
        else if (event_type === "ride_offer_withdrawn" && passengerId) pushTargets.push(passengerId);
        else if (
            [
                "ride_arrived",
                "ride_started",
                "ride_completed",
                "parcel_delivery_failed",
                "parcel_retry_started",
                "parcel_return_initiated",
                "parcel_returned_to_sender"
            ].includes(event_type) && passengerId
        ) pushTargets.push(passengerId);
        else if (event_type === "ride_cancelled") {
            const actor = payload?.cancelled_by;
            if (actor === "passenger" && driverId) pushTargets.push(driverId);
            else if (actor === "driver" && passengerId) pushTargets.push(passengerId);
        }
    }

    const pushResults = await Promise.all(
        pushTargets.map((userId) => sendPushToUser({ userId, ...pushContent }))
    );

    return success(res, "Ride lifecycle notification dispatched", {
        rooms: targetRooms,
        fcm: pushResults
    });
});

module.exports = router;
