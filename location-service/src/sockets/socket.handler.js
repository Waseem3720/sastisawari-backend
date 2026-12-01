// Real-time WebSocket Gateway for Live Tracking, Chat, and SOS Emergency
const { verifyToken, verifyAdminToken } = require("../utils/jwt");

function extractSocketToken(socket) {
    const authToken = socket.handshake.auth && socket.handshake.auth.token;
    const header = socket.handshake.headers && socket.handshake.headers.authorization;
    const raw = authToken || header;
    if (!raw) return null;
    return String(raw).startsWith("Bearer ") ? String(raw).slice(7) : String(raw);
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
        // 1. Join ride tracking room
        socket.on("join_ride_tracking", ({ rideId }) => {
            if (rideId) {
                socket.join(`ride_${rideId}`);
            }
        });

        // 2. Driver emits real-time GPS coordinate to passenger
        socket.on("driver_location_update", ({ rideId, latitude, longitude, heading, speed }) => {
            if (!socket.user || socket.user.primary_role !== "driver") return;
            if (rideId) {
                socket.to(`ride_${rideId}`).emit("live_driver_location", {
                    rideId,
                    latitude,
                    longitude,
                    heading,
                    speed,
                    timestamp: new Date().toISOString()
                });
            }
        });

        // 3. Real-time In-App Messaging
        socket.on("join_chat", ({ roomId }) => {
            if (roomId) {
                socket.join(`chat_${roomId}`);
            }
        });

        socket.on("send_chat_message", ({ roomId, message }) => {
            if (roomId && message) {
                socket.to(`chat_${roomId}`).emit("new_chat_message", message);
            }
        });

        // 4. Admin SOS Emergency Alert Channel
        socket.on("join_admin_sos", () => {
            if (!socket.admin) return;
            socket.join("admin_sos_channel");
        });

        socket.on("disconnect", () => {});
    });
}

module.exports = { initSockets };
