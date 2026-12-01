const { verifyAdminToken } = require("../utils/jwt");
const { error } = require("../utils/response");

// Admin Token Authentication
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

// Ensure Driver Role & Approval Gate
function requireDriver(req, res, next) {
    if (!req.user) {
        return error(res, "Authentication required", 401);
    }
    if (req.user.primary_role !== "driver") {
        return error(res, "Access restricted to drivers", 403);
    }
    next();
}

function requireVerifiedDriver(req, res, next) {
    if (!req.user) {
        return error(res, "Authentication required", 401);
    }
    if (!req.user.is_driver_verified) {
        return error(res, "Access denied. Driver account pending verification.", 403);
    }
    next();
}

module.exports = {
    adminAuthMiddleware,
    requireDriver,
    requireVerifiedDriver
};
