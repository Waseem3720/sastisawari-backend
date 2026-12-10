const SettingsModel = require("../models/settings.model");
const SubscriptionModel = require("../models/subscription.model");
const identityDb = require("../config/identityDb");
const { success, error } = require("../utils/response");

const VALID_PLAN_TYPES = new Set(["free", "paid", "promotional"]);

function createValidationError(message) {
    const err = new Error(message);
    err.statusCode = 400;
    return err;
}

function validateSubscriptionPlanPayload(raw = {}, existing = null) {
    const isUpdate = Boolean(existing);
    const payload = raw && typeof raw === "object" ? raw : {};

    const hasOwn = (k) => Object.prototype.hasOwnProperty.call(payload, k);

    // Name
    let name = existing ? existing.name : "";
    if (!isUpdate || hasOwn("name")) {
        name = String(payload.name ?? "").trim();
        if (!name) {
            throw createValidationError("Plan name is required");
        }
    }

    // Description
    const description = hasOwn("description")
        ? (payload.description != null && String(payload.description).trim() !== "" ? String(payload.description).trim() : null)
        : (existing ? existing.description : null);

    // Price (explicit check: 0 is valid numeric input; negative or missing on create is rejected)
    let price_pkr = existing ? Number(existing.price_pkr) : undefined;
    if (!isUpdate || hasOwn("price_pkr")) {
        if (payload.price_pkr === undefined || payload.price_pkr === null || payload.price_pkr === "") {
            throw createValidationError("price_pkr is required");
        }
        const parsedPrice = Number(payload.price_pkr);
        if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
            throw createValidationError("price_pkr must be a non-negative number");
        }
        price_pkr = Number(parsedPrice.toFixed(2));
    }

    // Plan type
    let plan_type = existing ? existing.plan_type : "paid";
    if (hasOwn("plan_type") && payload.plan_type !== undefined && payload.plan_type !== null && payload.plan_type !== "") {
        const normalizedType = String(payload.plan_type).trim().toLowerCase();
        if (!VALID_PLAN_TYPES.has(normalizedType)) {
            throw createValidationError("plan_type must be one of: free, paid, promotional");
        }
        plan_type = normalizedType;
    }

    // Active status
    let is_active = existing ? Boolean(existing.is_active) : true;
    if (hasOwn("is_active") && payload.is_active !== undefined && payload.is_active !== null) {
        if (typeof payload.is_active !== "boolean") {
            throw createValidationError("is_active must be a boolean");
        }
        is_active = payload.is_active;
    }

    // Max bookings (-1 = unlimited, or positive integer >= 1)
    let max_bookings = existing ? parseInt(existing.max_bookings, 10) : -1;
    if (hasOwn("max_bookings") && payload.max_bookings !== undefined && payload.max_bookings !== null && payload.max_bookings !== "") {
        const parsedBookings = Number(payload.max_bookings);
        if (!Number.isInteger(parsedBookings) || (parsedBookings !== -1 && parsedBookings < 1)) {
            throw createValidationError("max_bookings must be -1 (unlimited) or a positive integer");
        }
        max_bookings = parsedBookings;
    }

    // Duration: either positive duration_hours (> 0 with duration_days = 0) OR positive duration_days (> 0 with duration_hours = null)
    let duration_days = existing ? parseInt(existing.duration_days, 10) : 0;
    let duration_hours = existing && existing.duration_hours != null ? parseInt(existing.duration_hours, 10) : null;

    if (!isUpdate || hasOwn("duration_days") || hasOwn("duration_hours")) {
        const rawDays = hasOwn("duration_days") ? payload.duration_days : (existing ? existing.duration_days : 0);
        const rawHours = hasOwn("duration_hours") ? payload.duration_hours : (existing ? existing.duration_hours : null);

        const parsedDays = rawDays === undefined || rawDays === null || rawDays === "" ? 0 : Number(rawDays);
        const parsedHours = rawHours === undefined || rawHours === null || rawHours === "" ? 0 : Number(rawHours);

        if (!Number.isInteger(parsedDays) || parsedDays < 0) {
            throw createValidationError("duration_days must be a non-negative integer");
        }
        if (!Number.isInteger(parsedHours) || parsedHours < 0) {
            throw createValidationError("duration_hours must be a positive integer when provided");
        }
        if (parsedDays > 0 && parsedHours > 0) {
            throw createValidationError("Provide either duration_days or duration_hours, not both");
        }
        if (parsedDays <= 0 && parsedHours <= 0) {
            throw createValidationError("A positive duration in either duration_days or duration_hours is required");
        }

        if (parsedHours > 0) {
            duration_days = 0;
            duration_hours = parsedHours;
        } else {
            duration_days = parsedDays;
            duration_hours = null;
        }
    }

    return {
        name,
        description,
        price_pkr,
        duration_days,
        duration_hours,
        max_bookings,
        plan_type,
        is_active
    };
}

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
            const payload = req.body && typeof req.body === "object" ? req.body : {};
            const hasOwn = (k) => Object.prototype.hasOwnProperty.call(payload, k);
            const hasDriverThreshold = hasOwn("driver_negative_threshold")
                && payload.driver_negative_threshold !== undefined
                && payload.driver_negative_threshold !== null
                && payload.driver_negative_threshold !== "";
            const hasPassengerThreshold = hasOwn("passenger_negative_threshold")
                && payload.passenger_negative_threshold !== undefined
                && payload.passenger_negative_threshold !== null
                && payload.passenger_negative_threshold !== "";

            if (hasOwn("driver_negative_threshold") && !hasDriverThreshold) {
                return error(res, "driver_negative_threshold must be a finite non-negative number", 400);
            }
            if (hasOwn("passenger_negative_threshold") && !hasPassengerThreshold) {
                return error(res, "passenger_negative_threshold must be a finite non-negative number", 400);
            }
            if (hasDriverThreshold) {
                const v = Number(payload.driver_negative_threshold);
                if (typeof payload.driver_negative_threshold === "boolean" || !Number.isFinite(v) || v < 0) {
                    return error(res, "driver_negative_threshold must be a finite non-negative number", 400);
                }
            }
            if (hasPassengerThreshold) {
                const v = Number(payload.passenger_negative_threshold);
                if (typeof payload.passenger_negative_threshold === "boolean" || !Number.isFinite(v) || v < 0) {
                    return error(res, "passenger_negative_threshold must be a finite non-negative number", 400);
                }
            }

            let verifiedDriverIds = null;
            if (hasDriverThreshold || hasPassengerThreshold) {
                const current = await SettingsModel.getFinancialSettings();
                const nextDriver = hasDriverThreshold ? Number(Number(payload.driver_negative_threshold).toFixed(2)) : null;
                const nextPassenger = hasPassengerThreshold ? Number(Number(payload.passenger_negative_threshold).toFixed(2)) : null;
                const thresholdsChanging = !current
                    || (hasDriverThreshold && nextDriver !== Number(current.driver_negative_threshold))
                    || (hasPassengerThreshold && nextPassenger !== Number(current.passenger_negative_threshold));

                if (thresholdsChanging) {
                    // Fail safely with 503 if Identity DB is unavailable; never silently reconcile by wallets.user_type
                    verifiedDriverIds = await identityDb.getVerifiedDriverUserIds();
                }
            }

            const updated = await SettingsModel.updateFinancialSettings(payload, {
                verifiedDriverIds,
                getVerifiedDriverUserIds: identityDb.getVerifiedDriverUserIds
            });
            return success(res, "Financial settings updated successfully", updated);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // POST /api/v1/admin/wallets/reconcile-thresholds
    async reconcileWalletThresholds(req, res) {
        try {
            const verifiedDriverIds = await identityDb.getVerifiedDriverUserIds();
            const summary = await SettingsModel.reconcileAllWalletThresholds({ verifiedDriverIds });
            return success(res, "Existing wallet negative thresholds reconciled successfully", summary);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // POST /api/v1/admin/subscriptions/plans
    async createPlan(req, res) {
        try {
            const normalized = validateSubscriptionPlanPayload(req.body, null);
            const plan = await SubscriptionModel.createPlan(normalized);
            return success(res, "Subscription plan created successfully", plan, 201);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // GET /api/v1/admin/subscriptions/history
    async getAllSubscriptions(req, res) {
        try {
            const { limit, offset } = req.query;
            const history = await SubscriptionModel.getAllHistoryAdmin({
                limit: parseInt(limit, 10) || 100,
                offset: parseInt(offset, 10) || 0
            });
            const driversById = await identityDb.findDriverUsersByIds(
                history.map((row) => row.driver_user_id)
            );
            const mapped = history.map((row) => {
                const key = row.driver_user_id ? String(row.driver_user_id).trim().toLowerCase() : "";
                const driver = key ? driversById[key] : null;
                return {
                    ...row,
                    driver_name: driver?.full_name || null,
                    driver_phone: driver?.phone_number || null,
                    status: row.status ? String(row.status).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) : row.status
                };
            });
            return success(res, "All subscription history retrieved", mapped);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

Object.defineProperty(AdminPaymentController, "validateSubscriptionPlanPayload", {
    value: validateSubscriptionPlanPayload
});

module.exports = AdminPaymentController;
