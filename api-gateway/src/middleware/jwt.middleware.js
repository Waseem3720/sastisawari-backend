const jwt = require("jsonwebtoken");
const config = require("../config/config");

const PUBLIC_PREFIXES = [
    "/health",
    "/socket.io",
    "/api/v1/auth/config",
    "/api/v1/auth/request-otp",
    "/api/v1/auth/verify-otp",
    "/api/v1/auth/google",
    "/api/v1/admin/auth/login",
    "/api/v1/vehicles",
    "/api/v1/content",
    "/api/v1/wallet/topup/callback",
    "/api/v1/payouts/callback",
    "/api/v1/telephony/voice-webhook"
];

function isPublicPath(path) {
    return PUBLIC_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

function gatewayJwtVerify(req, res, next) {
    const mode = config.auth.gatewayJwtVerify;
    if (mode === "off") return next();

    // Public endpoints (including /api/v1/content/map-config called by Admin Dashboard and apps)
    // must not fail when callers send an Admin JWT, User JWT, or no Authorization header.
    if (isPublicPath(req.path)) {
        return next();
    }

    const authHeader = req.headers.authorization;
    if (!authHeader) {
        if (mode === "required") {
            return res.status(401).json({ success: false, message: "Authorization token is required" });
        }
        return next();
    }

    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : authHeader;
    const isAdminRoute = req.path.startsWith("/api/v1/admin");
    const secret = isAdminRoute ? config.auth.adminJwtSecret : config.auth.jwtSecret;

    try {
        req.verifiedToken = jwt.verify(token, secret);
        return next();
    } catch {
        return res.status(401).json({
            success: false,
            message: isAdminRoute ? "Invalid or expired admin session" : "Invalid or expired token"
        });
    }
}

module.exports = gatewayJwtVerify;
