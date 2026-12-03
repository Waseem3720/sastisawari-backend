const ChatModel = require("../models/chat.model");
const { sendPushToUser } = require("../utils/fcm");
const { assertChatParticipant, normalizeUuid } = require("../utils/rideContext");
const { success, error } = require("../utils/response");

const ChatController = {
    // GET /api/v1/chat/rooms/:referenceId/messages
    async getMessages(req, res) {
        try {
            const referenceId = normalizeUuid(req.params.referenceId);
            const roomType = req.query.room_type || "ride_chat";

            await assertChatParticipant({ roomType, referenceId, user: req.user, admin: req.admin });

            const room = await ChatModel.getOrCreateRoom(roomType, referenceId);
            const messages = await ChatModel.getRoomMessages(room.id);

            return success(res, "Chat history retrieved", {
                room_id: room.id,
                is_active: room.is_active,
                messages
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // POST /api/v1/chat/rooms/:referenceId/send
    async sendMessage(req, res) {
        try {
            const referenceId = normalizeUuid(req.params.referenceId);
            const { message_text, attachment_url, sender_name, room_type = "ride_chat" } = req.body || {};

            if (!String(message_text || "").trim() && !attachment_url) {
                return error(res, "Message text or attachment is required", 400);
            }

            const access = await assertChatParticipant({
                roomType: room_type,
                referenceId,
                user: req.user,
                admin: req.admin
            });

            const room = await ChatModel.getOrCreateRoom(room_type, referenceId);
            if (!room.is_active) {
                return error(res, "This chat room has been closed", 400);
            }

            const defaultSender = access.isDriver
                ? "Captain"
                : access.isPassenger
                    ? "Passenger"
                    : (access.isStaff || access.isAdmin || access.isAssignedAgent)
                        ? "Support Agent"
                        : "User";
            const msg = await ChatModel.sendMessage({
                room_id: room.id,
                sender_user_id: normalizeUuid(req.user.id),
                sender_name: (sender_name && String(sender_name).trim()) || defaultSender,
                message_text: String(message_text || "").trim(),
                attachment_url: attachment_url || null
            });

            const io = req.app.get("io");
            if (io) {
                io.to(`chat_${referenceId}`).emit("new_chat_message", msg);
            }

            if (room_type === "ride_chat" && access.ride) {
                const recipientId = access.isPassenger ? access.ride.driver_user_id : access.ride.passenger_user_id;
                if (recipientId) {
                    void sendPushToUser({
                        userId: recipientId,
                        title: `New message from ${msg.sender_name}`,
                        body: msg.message_text || "Sent an attachment",
                        data: { event_type: "new_chat_message", ride_id: referenceId, room_id: room.id }
                    });
                }
            }

            return success(res, "Message sent successfully", msg, 201);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    }
};

module.exports = ChatController;
