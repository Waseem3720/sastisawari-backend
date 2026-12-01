const SupportModel = require("../models/support.model");
const { success, error } = require("../utils/response");

const SupportController = {
    // POST /api/v1/support/tickets
    async createTicket(req, res) {
        try {
            const { ride_id, category, subject, message } = req.body;

            if (!category || !subject) {
                return error(res, "Category and subject are required", 400);
            }

            const ticket = await SupportModel.createTicket({
                user_id: req.user.id,
                ride_id: ride_id || null,
                category,
                subject,
                message_text: message
            });

            return success(res, "Support ticket created. Our team will review shortly.", ticket, 201);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/support/tickets
    async getMyTickets(req, res) {
        try {
            const tickets = await SupportModel.getUserTickets(req.user.id);
            return success(res, "User tickets retrieved", tickets);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/support/tickets/:id/messages
    async getMessages(req, res) {
        try {
            const ticketId = req.params.id;
            const messages = await SupportModel.getTicketMessages(ticketId);
            return success(res, "Messages retrieved", messages);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/support/tickets/:id/messages
    async sendMessage(req, res) {
        try {
            const ticketId = req.params.id;
            const { message, attachment_url } = req.body;

            if (!message) {
                return error(res, "Message text is required", 400);
            }

            const msg = await SupportModel.addMessage({
                ticket_id: ticketId,
                sender_user_id: req.user.id,
                sender_type: req.user.primary_role === "admin" ? "agent" : "user",
                message_text: message,
                attachment_url
            });

            return success(res, "Message sent", msg, 201);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = SupportController;
