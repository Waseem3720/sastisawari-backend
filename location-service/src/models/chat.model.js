const db = require("../config/db");

const ChatModel = {
    // Get or initialize a chat room for an active trip
    async getOrCreateRoom(roomType, referenceId) {
        const existing = await db.query(
            "SELECT * FROM chat_rooms WHERE room_type = $1 AND reference_id = $2",
            [roomType, referenceId]
        );
        if (existing.rows[0]) return existing.rows[0];

        const res = await db.query(
            `INSERT INTO chat_rooms (room_type, reference_id, is_active)
             VALUES ($1, $2, TRUE)
             RETURNING *`,
            [roomType, referenceId]
        );
        return res.rows[0];
    },

    async sendMessage({ room_id, sender_user_id, sender_name, message_text, attachment_url = null }) {
        const res = await db.query(
            `INSERT INTO chat_messages (
                room_id, sender_user_id, sender_name, message_text, attachment_url
            ) VALUES ($1, $2, $3, $4, $5)
            RETURNING *`,
            [room_id, sender_user_id, sender_name, message_text, attachment_url]
        );
        return res.rows[0];
    },

    async getRoomMessages(roomId) {
        const res = await db.query(
            "SELECT * FROM chat_messages WHERE room_id = $1 ORDER BY sent_at ASC",
            [roomId]
        );
        return res.rows;
    },

    async closeRoom(referenceId) {
        await db.query(
            "UPDATE chat_rooms SET is_active = FALSE, closed_at = CURRENT_TIMESTAMP WHERE reference_id = $1",
            [referenceId]
        );
    }
};

module.exports = ChatModel;
