const ChatModel = require("../models/chat.model");
const { success, error } = require("../utils/response");

const ChatController = {
    // GET /api/v1/chat/rooms/:referenceId/messages
    async getMessages(req, res) {
        try {
            const referenceId = req.params.referenceId;
            const roomType = req.query.room_type || "ride_chat";

            const room = await ChatModel.getOrCreateRoom(roomType, referenceId);
            const messages = await ChatModel.getRoomMessages(room.id);

            return success(res, "Chat history retrieved", {
                room_id: room.id,
                is_active: room.is_active,
                messages
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/chat/rooms/:referenceId/send
    async sendMessage(req, res) {
        try {
            const referenceId = req.params.referenceId;
            const { message_text, attachment_url, sender_name, room_type = "ride_chat" } = req.body;

            if (!message_text && !attachment_url) {
                return error(res, "Message text or attachment is required", 400);
            }

            const room = await ChatModel.getOrCreateRoom(room_type, referenceId);
            if (!room.is_active) {
                return error(res, "This chat room has been closed", 400);
            }

            const msg = await ChatModel.sendMessage({
                room_id: room.id,
                sender_user_id: req.user.id,
                sender_name: sender_name || "User",
                message_text: message_text || "",
                attachment_url: attachment_url || null
            });

            const io = req.app.get("io");
            if (io) {
                io.to(`chat_${referenceId}`).emit("new_chat_message", msg);
            }

            return success(res, "Message sent successfully", msg, 201);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = ChatController;
