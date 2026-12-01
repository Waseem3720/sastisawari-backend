// Simple in-memory IP rate limiter to protect microservices from spam

const requestCounts = new Map();
const WINDOW_MS = 60 * 1000; // 1 minute
const MAX_REQUESTS_PER_WINDOW = 300;

function rateLimiter(req, res, next) {
    const ip = req.ip || req.connection.remoteAddress || "unknown_ip";
    const now = Date.now();

    const record = requestCounts.get(ip);

    if (!record || now > record.resetTime) {
        requestCounts.set(ip, { count: 1, resetTime: now + WINDOW_MS });
        return next();
    }

    record.count++;

    if (record.count > MAX_REQUESTS_PER_WINDOW) {
        return res.status(429).json({
            success: false,
            message: "Too Many Requests. Please slow down and try again shortly."
        });
    }

    next();
}

// Clean up expired entries every 5 minutes
setInterval(() => {
    const now = Date.now();
    for (const [ip, record] of requestCounts.entries()) {
        if (now > record.resetTime) {
            requestCounts.delete(ip);
        }
    }
}, 5 * 60 * 1000).unref();

module.exports = rateLimiter;
