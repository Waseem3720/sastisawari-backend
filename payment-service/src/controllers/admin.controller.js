const SettingsModel = require("../models/settings.model");
const SubscriptionModel = require("../models/subscription.model");
const { success, error } = require("../utils/response");

const AdminPaymentController = {
    // GET /api/v1/admin/settings/financial
    async getSettings(req, res) {
        try {
            const settings = await SettingsModel.getFinancialSettings();
            const taxes = await SettingsModel.getProvincialTaxes();
            return success(res, "Financial settings retrieved", { settings, taxes });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // PUT /api/v1/admin/settings/financial
    async updateSettings(req, res) {
        try {
            const updated = await SettingsModel.updateFinancialSettings(req.body);
            return success(res, "Financial settings updated successfully", updated);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/admin/subscriptions/plans
    async createPlan(req, res) {
        try {
            const { name, description, price_pkr, duration_days, duration_hours, max_bookings } = req.body;

            if (!name || !price_pkr || !duration_days) {
                return error(res, "name, price_pkr, and duration_days are required", 400);
            }

            const plan = await SubscriptionModel.createPlan({
                name,
                description,
                price_pkr: Number(price_pkr),
                duration_days: parseInt(duration_days, 10),
                duration_hours: duration_hours ? parseInt(duration_hours, 10) : null,
                max_bookings: max_bookings ? parseInt(max_bookings, 10) : -1
            });

            return success(res, "Subscription plan created successfully", plan, 201);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/admin/subscriptions/history
    async getAllSubscriptions(req, res) {
        try {
            const { limit, offset } = req.query;
            const history = await SubscriptionModel.getAllHistoryAdmin({
                limit: parseInt(limit, 10) || 20,
                offset: parseInt(offset, 10) || 0
            });
            const mapped = history.map((row) => ({
                ...row,
                status: row.status ? String(row.status).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) : row.status
            }));
            return success(res, "All subscription history retrieved", mapped);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = AdminPaymentController;
