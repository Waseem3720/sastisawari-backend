const db = require("../config/db");

const SupportModel = {
    async createTicket({ user_id, ride_id = null, category, subject, message_text }) {
        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            const ticketNumber = `TCK-${Math.floor(10000 + Math.random() * 90000)}`;

            const ticketRes = await client.query(
                `INSERT INTO support_tickets (
                    ticket_number, user_id, ride_id, category, subject, status, priority
                ) VALUES ($1, $2, $3, $4, $5, 'pending', 'medium')
                RETURNING *`,
                [ticketNumber, user_id, ride_id, category, subject]
            );
            const ticket = ticketRes.rows[0];

            if (message_text) {
                await client.query(
                    `INSERT INTO support_ticket_messages (
                        ticket_id, sender_user_id, sender_type, message_text
                    ) VALUES ($1, $2, 'user', $3)`,
                    [ticket.id, user_id, message_text]
                );
            }

            await client.query("COMMIT");
            return ticket;
        } catch (err) {
            await client.query("ROLLBACK");
            throw err;
        } finally {
            client.release();
        }
    },

    async getTicketById(ticketId) {
        const res = await db.query(
            "SELECT * FROM support_tickets WHERE id = $1",
            [ticketId]
        );
        return res.rows[0] || null;
    },

    async getUserTickets(userId) {
        const res = await db.query(
            "SELECT * FROM support_tickets WHERE user_id = $1 ORDER BY created_at DESC",
            [userId]
        );
        return res.rows;
    },

    async getAllTicketsAdmin({ status = null, category = null, limit = 20, offset = 0 }) {
        let query = "SELECT * FROM support_tickets WHERE 1=1";
        const params = [];

        if (status) {
            params.push(status);
            query += ` AND status = $${params.length}`;
        }

        if (category) {
            params.push(category);
            query += ` AND category = $${params.length}`;
        }

        query += ` ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
        params.push(limit, offset);

        const res = await db.query(query, params);
        return res.rows;
    },

    async getTicketMessages(ticketId) {
        const res = await db.query(
            "SELECT * FROM support_ticket_messages WHERE ticket_id = $1 ORDER BY created_at ASC",
            [ticketId]
        );
        return res.rows;
    },

    async addMessage({ ticket_id, sender_user_id, sender_type, message_text, attachment_url = null }) {
        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");
            const res = await client.query(
                `INSERT INTO support_ticket_messages (
                    ticket_id, sender_user_id, sender_type, message_text, attachment_url
                ) VALUES ($1, $2, $3, $4, $5)
                RETURNING *`,
                [ticket_id, sender_user_id, sender_type, message_text, attachment_url]
            );
            await client.query(
                "UPDATE support_tickets SET updated_at = CURRENT_TIMESTAMP WHERE id = $1",
                [ticket_id]
            );
            await client.query("COMMIT");
            return res.rows[0];
        } catch (err) {
            await client.query("ROLLBACK");
            throw err;
        } finally {
            client.release();
        }
    },

    async updateTicketStatus(ticketId, status, agentId = null) {
        const res = await db.query(
            `UPDATE support_tickets 
             SET status = $2, 
                 assigned_agent_id = COALESCE($3, assigned_agent_id),
                 updated_at = CURRENT_TIMESTAMP 
             WHERE id = $1 
             RETURNING *`,
            [ticketId, status, agentId]
        );
        return res.rows[0] || null;
    }
};

module.exports = SupportModel;
