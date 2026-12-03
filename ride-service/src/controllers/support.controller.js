const SupportModel = require("../models/support.model");
const RideModel = require("../models/ride.model");
const { isValidUuid, normalizeUuid } = require("../utils/validation");
const { success, error } = require("../utils/response");

const STAFF_ROLES = new Set(["admin", "support", "manager"]);

function canAccessTicket(ticket, user) {
    const userId = normalizeUuid(user.id);
    if (normalizeUuid(ticket.user_id) === userId) return true;
    return STAFF_ROLES.has(user.primary_role);
}

const SupportController = {
    // POST /api/v1/support/tickets
    async createTicket(req, res) {
        try {
            const { ride_id, category, subject, message } = req.body || {};

            if (!category || !String(category).trim() || !subject || !String(subject).trim()) {
                return error(res, "Category and subject are required", 400);
            }

            const userId = normalizeUuid(req.user.id);
            let normalizedRideId = null;
            if (ride_id) {
                normalizedRideId = normalizeUuid(ride_id);
                if (!isValidUuid(normalizedRideId)) {
                    return error(res, "Valid ride_id UUID is required", 400);
                }
                const ride = await RideModel.findById(normalizedRideId);
                if (!ride) {
                    return error(res, "Referenced ride not found", 404);
                }
                const isParticipant = normalizeUuid(ride.passenger_user_id) === userId
                    || (Boolean(ride.driver_user_id) && normalizeUuid(ride.driver_user_id) === userId);
                if (!isParticipant) {
                    return error(res, "You can only create a ticket for your own rides", 403);
                }
            }

            const ticket = await SupportModel.createTicket({
                user_id: userId,
                ride_id: normalizedRideId,
                category: String(category).trim(),
                subject: String(subject).trim(),
                message_text: message ? String(message).trim() : null
            });

            return success(res, "Support ticket created. Our team will review shortly.", ticket, 201);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/support/tickets
    async getMyTickets(req, res) {
        try {
            const tickets = await SupportModel.getUserTickets(normalizeUuid(req.user.id));
            return success(res, "User tickets retrieved", tickets);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/support/tickets/:id/messages
    async getMessages(req, res) {
        try {
            const ticketId = normalizeUuid(req.params.id);
            if (!isValidUuid(ticketId)) {
                return error(res, "Valid support ticket ID UUID is required", 400);
            }

            const ticket = await SupportModel.getTicketById(ticketId);
            if (!ticket) {
                return error(res, "Support ticket not found", 404);
            }
            if (!canAccessTicket(ticket, req.user)) {
                return error(res, "You are not authorized to access this support ticket", 403);
            }

            const messages = await SupportModel.getTicketMessages(ticketId);
            return success(res, "Messages retrieved", messages);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/support/tickets/:id/messages
    async sendMessage(req, res) {
        try {
            const ticketId = normalizeUuid(req.params.id);
            if (!isValidUuid(ticketId)) {
                return error(res, "Valid support ticket ID UUID is required", 400);
            }

            const { message, attachment_url } = req.body || {};
            const trimmedMessage = String(message || "").trim();
            if (!trimmedMessage) {
                return error(res, "Message text is required", 400);
            }

            const ticket = await SupportModel.getTicketById(ticketId);
            if (!ticket) {
                return error(res, "Support ticket not found", 404);
            }
            if (!canAccessTicket(ticket, req.user)) {
                return error(res, "You are not authorized to reply to this support ticket", 403);
            }
            if (["completed", "rejected"].includes(ticket.status)) {
                return error(res, `Support ticket is already ${ticket.status} and cannot receive new replies`, 400);
            }

            const msg = await SupportModel.addMessage({
                ticket_id: ticketId,
                sender_user_id: normalizeUuid(req.user.id),
                sender_type: STAFF_ROLES.has(req.user.primary_role) ? "agent" : "user",
                message_text: trimmedMessage,
                attachment_url: attachment_url || null
            });

            return success(res, "Message sent", msg, 201);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = SupportController;
