const { verifyToken } = require("../utils/jwt");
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

module.exports = authMiddleware;
