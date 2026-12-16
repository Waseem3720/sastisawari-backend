// Real-time WebSocket Gateway for Live Tracking, Chat, and SOS Emergency
const { verifyToken, verifyAdminToken } = require("../utils/jwt");
const ChatModel = require("../models/chat.model");
const LocationModel = require("../models/location.model");
const {
    normalizeUuid,
    isValidUuid,
    fetchRideContext,
    assertRideParticipant,
    assertChatParticipant
} = require("../utils/rideContext");

const ACTIVE_TRACKING_STATUSES = new Set(["accepted", "arrived", "ongoing"]);
const VERIFY_CACHE_TTL_MS = 15000;
const PERSIST_INTERVAL_MS = 3000;
const ENDED_RIDE_TTL_MS = 60000;
const recentlyEndedRides = new Map();

function markRideTrackingEnded(rideId) {
    const normalized = normalizeUuid(rideId);
    if (!normalized) return;
    const now = Date.now();
    recentlyEndedRides.set(normalized, now);
    if (recentlyEndedRides.size > 500) {
        for (const [id, endedAt] of recentlyEndedRides) {
            if (now - endedAt > ENDED_RIDE_TTL_MS) {
                recentlyEndedRides.delete(id);
            }
        }
    }
}

function parseCoordinate(value, min, max) {
    if (value === null || value === undefined || value === "" || typeof value === "boolean") {
        return null;
    }
    const num = Number(value);
    if (!Number.isFinite(num) || num < min || num > max) {
        return null;
    }
    return num;
}

function normalizeHeadingDegrees(value) {
    if (value === undefined || value === null || value === "") return 0.0;
    const num = Number(value);
    if (!Number.isFinite(num)) return 0.0;
    const wrapped = num >= 0 && num <= 360 ? num : ((num % 360) + 360) % 360;
    return Number(wrapped.toFixed(2));
}

function normalizeSpeedKmh(value) {
    if (value === undefined || value === null || value === "") return 0.0;
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0) return 0.0;
    return Number(Math.min(999.99, num).toFixed(2));
}

function extractSocketToken(socket) {
    const authToken = socket.handshake.auth && socket.handshake.auth.token;
    const header = socket.handshake.headers && socket.handshake.headers.authorization;
    const raw = authToken || header;
    if (!raw) return null;
    return String(raw).startsWith("Bearer ") ? String(raw).slice(7) : String(raw);
}

function emitSocketError(socket, event, message) {
    socket.emit("socket_error", { event, message });
}

function initSockets(io) {
    io.use((socket, next) => {
        const token = extractSocketToken(socket);
        if (!token) {
            return next(new Error("Authentication token is required"));
        }
        try {
            socket.user = verifyToken(token);
            return next();
        } catch {
            try {
                socket.admin = verifyAdminToken(token);
                return next();
            } catch {
                return next(new Error("Invalid or expired token"));
            }
        }
    });

    io.on("connection", (socket) => {
        socket.verifiedDriverRides = new Map();
        socket.lastLocationPersist = new Map();

        // Auto-join user room so targeted ride offer notifications reach the user before explicit room join
        if (socket.user && socket.user.id) {
            const userId = normalizeUuid(socket.user.id);
            if (userId) {
                socket.join(`user_${userId}`);
            }
        }

        // 1. Join ride tracking room (authorized ride participants or admin only)
        socket.on("join_ride_tracking", async ({ rideId } = {}) => {
            try {
                const normalized = normalizeUuid(rideId);
                if (!isValidUuid(normalized)) {
                    return emitSocketError(socket, "join_ride_tracking", "Valid rideId UUID is required");
                }
                const context = await fetchRideContext(normalized);
                if (!socket.admin) {
                    assertRideParticipant(context, socket.user?.id);
                }
                socket.join(`ride_${normalized}`);
            } catch (err) {
                emitSocketError(socket, "join_ride_tracking", err.message);
            }
        });

        // 2. Driver emits real-time GPS coordinate to passenger (assigned active driver only)
        socket.on("driver_location_update", async ({ rideId, latitude, longitude, heading, speed } = {}) => {
            try {
                if (!socket.user || socket.user.primary_role !== "driver") {
                    return emitSocketError(socket, "driver_location_update", "Access restricted to drivers");
                }
                const normalized = normalizeUuid(rideId);
                if (!isValidUuid(normalized)) {
                    return emitSocketError(socket, "driver_location_update", "Valid rideId UUID is required");
                }

                const lat = parseCoordinate(latitude, -90, 90);
                const lng = parseCoordinate(longitude, -180, 180);
                if (lat === null || lng === null) {
                    return emitSocketError(
                        socket,
                        "driver_location_update",
                        "Valid numeric latitude (-90..90) and longitude (-180..180) are required"
                    );
                }

                const driverId = normalizeUuid(socket.user.id);
                const now = Date.now();
                const endedAt = recentlyEndedRides.get(normalized) || 0;
                let cached = socket.verifiedDriverRides.get(normalized);
                if (cached && (now > cached.expiresAt || endedAt >= cached.verifiedAt)) {
                    socket.verifiedDriverRides.delete(normalized);
                    cached = null;
                }

                if (!cached) {
                    const context = await fetchRideContext(normalized);
                    const ride = context.ride;
                    if (!ride.driver_user_id || normalizeUuid(ride.driver_user_id) !== driverId) {
                        return emitSocketError(socket, "driver_location_update", "You are not the assigned driver for this ride");
                    }
                    if (!ACTIVE_TRACKING_STATUSES.has(ride.status)) {
                        return emitSocketError(socket, "driver_location_update", `Ride is '${ride.status}' and not active for tracking`);
                    }
                    const vehicleTypeCode = typeof ride.vehicle_type_code === "string" && ride.vehicle_type_code.trim()
                        ? ride.vehicle_type_code.trim().slice(0, 30)
                        : null;
                    cached = {
                        verifiedAt: now,
                        expiresAt: now + VERIFY_CACHE_TTL_MS,
                        vehicleTypeCode
                    };
                    socket.verifiedDriverRides.set(normalized, cached);
                }

                const safeHeading = normalizeHeadingDegrees(heading);
                const safeSpeed = normalizeSpeedKmh(speed);

                socket.to(`ride_${normalized}`).emit("live_driver_location", {
                    rideId: normalized,
                    latitude: lat,
                    longitude: lng,
                    heading: safeHeading,
                    speed: safeSpeed,
                    timestamp: new Date().toISOString()
                });

                const lastPersistedAt = socket.lastLocationPersist.get(normalized) || 0;
                if (now - lastPersistedAt >= PERSIST_INTERVAL_MS) {
                    socket.lastLocationPersist.set(normalized, now);
                    try {
                        await Promise.all([
                            LocationModel.upsertLocation({
                                driver_user_id: driverId,
                                vehicle_type_code: cached.vehicleTypeCode,
                                latitude: lat,
                                longitude: lng,
                                heading_degrees: safeHeading,
                                speed_kmh: safeSpeed,
                                is_online: true,
                                current_ride_id: normalized
                            }),
                            LocationModel.saveBreadcrumb({
                                ride_id: normalized,
                                driver_user_id: driverId,
                                latitude: lat,
                                longitude: lng,
                                speed_kmh: safeSpeed
                            })
                        ]);
                    } catch (persistErr) {
                        socket.lastLocationPersist.delete(normalized);
                        console.error("Failed to persist socket driver location:", persistErr.message);
                    }
                }
            } catch (err) {
                emitSocketError(socket, "driver_location_update", err.message);
            }
        });

        // 3. Real-time In-App Messaging (authorized participants only)
        socket.on("join_chat", async ({ roomId, room_type = "ride_chat" } = {}) => {
            try {
                const normalized = normalizeUuid(roomId);
                await assertChatParticipant({
                    roomType: room_type,
                    referenceId: normalized,
                    user: socket.user,
                    admin: socket.admin
                });
                socket.join(`chat_${normalized}`);
            } catch (err) {
                emitSocketError(socket, "join_chat", err.message);
            }
        });

        socket.on("send_chat_message", async ({ roomId, room_type = "ride_chat", message } = {}) => {
            try {
                const normalized = normalizeUuid(roomId);
                if (!message) {
                    return emitSocketError(socket, "send_chat_message", "Message payload is required");
                }
                await assertChatParticipant({
                    roomType: room_type,
                    referenceId: normalized,
                    user: socket.user,
                    admin: socket.admin
                });
                const room = await ChatModel.getOrCreateRoom(room_type, normalized);
                if (!room.is_active) {
                    return emitSocketError(socket, "send_chat_message", "This chat room has been closed");
                }
                socket.to(`chat_${normalized}`).emit("new_chat_message", message);
            } catch (err) {
                emitSocketError(socket, "send_chat_message", err.message);
            }
        });

        // 4. Admin SOS Emergency Alert Channel
        socket.on("join_admin_sos", () => {
            if (!socket.admin) {
                return emitSocketError(socket, "join_admin_sos", "Admin authentication required");
            }
            socket.join("admin_sos_channel");
        });

        socket.on("disconnect", () => {});
    });
}

module.exports = { initSockets, markRideTrackingEnded };
