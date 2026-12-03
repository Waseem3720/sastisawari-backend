const { verifyToken, verifyAdminToken } = require("../utils/jwt");
const { error } = require("../utils/response");
const { findDriverEligibility } = require("../config/identityDb");
const { isValidUuid, normalizeUuid } = require("../utils/validation");

function authMiddleware(req, res, next) {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
        return error(res, "Authorization token is required", 401);
    }

    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : authHeader;

    try {
        const decoded = verifyToken(token);
        req.user = decoded;
        next();
    } catch (err) {
        return error(res, "Invalid or expired token", 401);
    }
}

function adminAuthMiddleware(req, res, next) {
    const authHeader = req.headers.authorization;
    if (!authHeader) {
        return error(res, "Admin authorization token is required", 401);
    }

    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : authHeader;

    try {
        const decoded = verifyAdminToken(token);
        req.admin = decoded;
        next();
    } catch (err) {
        return error(res, "Invalid or expired admin session", 401);
    }
}

function requirePassenger(req, res, next) {
    if (!req.user) {
        return error(res, "Authentication required", 401);
    }
    if (req.user.primary_role !== "passenger") {
        return error(res, "Access restricted to passengers", 403);
    }
    next();
}

function requireDriver(req, res, next) {
    if (!req.user) {
        return error(res, "Authentication required", 401);
    }
    if (req.user.primary_role !== "driver") {
        return error(res, "Access restricted to drivers", 403);
    }
    next();
}

async function requireVerifiedDriver(req, res, next) {
    if (!req.user) {
        return error(res, "Authentication required", 401);
    }
    if (req.user.primary_role !== "driver") {
        return error(res, "Access restricted to drivers", 403);
    }
    if (!isValidUuid(req.user.id)) {
        return error(res, "Invalid authenticated driver identity", 401);
    }
    const normalizedDriverId = normalizeUuid(req.user.id);

    try {
        const eligibility = await findDriverEligibility(normalizedDriverId);
        if (!eligibility) {
            return error(res, "Driver account not found", 403);
        }
        if (eligibility.status !== "active") {
            return error(res, `Driver account is ${eligibility.status}. Access denied.`, 403);
        }
        if (eligibility.primary_role !== "driver") {
            return error(res, "Access restricted to drivers", 403);
        }
        if (!eligibility.is_driver_verified || !eligibility.driver_profile_id || eligibility.approval_status !== "approved") {
            return error(res, "Access denied. Driver account must be verified and approved.", 403);
        }

        req.driverProfile = {
            id: eligibility.driver_profile_id,
            approval_status: eligibility.approval_status
        };
        return next();
    } catch (err) {
        return error(res, "Unable to verify driver account status", 503);
    }
}

module.exports = {
    authMiddleware,
    adminAuthMiddleware,
    requirePassenger,
    requireDriver,
    requireVerifiedDriver
};
