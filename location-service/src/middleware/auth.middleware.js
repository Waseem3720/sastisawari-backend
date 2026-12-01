const { verifyToken, verifyAdminToken } = require("../utils/jwt");
const { error } = require("../utils/response");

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

module.exports = {
    authMiddleware,
    adminAuthMiddleware
};
