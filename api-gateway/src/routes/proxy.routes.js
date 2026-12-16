const { createProxyMiddleware } = require("http-proxy-middleware");
const config = require("../config/config");

function setupProxies(app) {
    const proxyOptions = (target) => ({
        target,
        changeOrigin: true,
        xfwd: true,
        pathRewrite: (_path, req) => req.originalUrl,
        on: {
            error: (err, req, res) => {
                console.error(`Proxy Error connecting to ${target}:`, err.message);
                if (!res.headersSent) {
                    res.status(502).json({
                        success: false,
                        message: `Failed to connect to microservice at ${target}`,
                        error: err.message
                    });
                }
            }
        }
    });

    // 1. Identity Service (Port 5001)
    app.use("/api/v1/auth", createProxyMiddleware(proxyOptions(config.services.identity)));
    app.use("/api/v1/admin/auth", createProxyMiddleware(proxyOptions(config.services.identity)));
    app.use("/api/v1/users", createProxyMiddleware(proxyOptions(config.services.identity)));
    app.use("/api/v1/driver", createProxyMiddleware(proxyOptions(config.services.identity)));
    // Media uploads (multipart/form-data) — streamed through untouched, no JSON parsing.
    app.use("/api/v1/media", createProxyMiddleware(proxyOptions(config.services.identity)));
    app.use("/api/v1/vehicles", createProxyMiddleware(proxyOptions(config.services.identity)));
    // Online drivers map location-service ke paas hai — specific path pehle register karo.
    app.use("/api/v1/admin/drivers/online-map", createProxyMiddleware(proxyOptions(config.services.location)));
    app.use("/api/v1/admin/drivers", createProxyMiddleware(proxyOptions(config.services.identity)));
    app.use("/api/v1/admin/customers", createProxyMiddleware(proxyOptions(config.services.identity)));
    app.use("/api/v1/admin/roles", createProxyMiddleware(proxyOptions(config.services.identity)));
    app.use("/api/v1/admin/employees", createProxyMiddleware(proxyOptions(config.services.identity)));
    app.use("/api/v1/admin/referrals", createProxyMiddleware(proxyOptions(config.services.identity)));

    // 2. Ride Service (Port 5002)
    app.use("/api/v1/rides", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/cab", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/intercity", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/rental", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/parcel", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/freight", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/support", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/admin/cab", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/admin/intercity", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/admin/parcel", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/admin/freight", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/admin/bookings", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/admin/settlements", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/admin/zones", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/admin/rental-packages", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/admin/rental", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/admin/support", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/admin/settings/ride", createProxyMiddleware(proxyOptions(config.services.ride)));

    // 3. Location & Communication Service (Port 5003)
    app.use("/api/v1/location", createProxyMiddleware(proxyOptions(config.services.location)));
    app.use("/api/v1/safety", createProxyMiddleware(proxyOptions(config.services.location)));
    app.use("/api/v1/chat", createProxyMiddleware(proxyOptions(config.services.location)));
    app.use("/api/v1/telephony", createProxyMiddleware(proxyOptions(config.services.location)));
    app.use("/api/v1/content", createProxyMiddleware(proxyOptions(config.services.location)));
    app.use("/api/v1/admin/sos", createProxyMiddleware(proxyOptions(config.services.location)));
    app.use("/api/v1/admin/notifications", createProxyMiddleware(proxyOptions(config.services.location)));
    app.use("/api/v1/notifications", createProxyMiddleware(proxyOptions(config.services.location)));
    app.use("/api/v1/admin/settings/email-templates", createProxyMiddleware(proxyOptions(config.services.location)));
    app.use("/api/v1/admin/settings/telephony", createProxyMiddleware(proxyOptions(config.services.location)));
    app.use("/api/v1/admin/settings/fcm", createProxyMiddleware(proxyOptions(config.services.location)));
    app.use("/api/v1/admin/settings/sos", createProxyMiddleware(proxyOptions(config.services.location)));

    // 4. Payment Service (Port 5004)
    app.use("/api/v1/wallet", createProxyMiddleware(proxyOptions(config.services.payment)));
    app.use("/api/v1/subscriptions", createProxyMiddleware(proxyOptions(config.services.payment)));
    app.use("/api/v1/payouts", createProxyMiddleware(proxyOptions(config.services.payment)));
    app.use("/api/v1/loyalty", createProxyMiddleware(proxyOptions(config.services.payment)));
    app.use("/api/v1/admin/wallets", createProxyMiddleware(proxyOptions(config.services.payment)));
    app.use("/api/v1/admin/payout-requests", createProxyMiddleware(proxyOptions(config.services.payment)));
    app.use("/api/v1/admin/settings/financial", createProxyMiddleware(proxyOptions(config.services.payment)));
    app.use("/api/v1/admin/settings/gateways", createProxyMiddleware(proxyOptions(config.services.payment)));
    app.use("/api/v1/admin/subscriptions", createProxyMiddleware(proxyOptions(config.services.payment)));

    // 5. Admin Dashboard Extensions
    app.use("/api/v1/admin/dashboard", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/admin/dispatch", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/admin/services", createProxyMiddleware(proxyOptions(config.services.ride)));
    app.use("/api/v1/admin/offers", createProxyMiddleware(proxyOptions(config.services.ride)));

    app.use("/api/v1/admin/vehicles", createProxyMiddleware(proxyOptions(config.services.identity)));
    app.use("/api/v1/admin/media", createProxyMiddleware(proxyOptions(config.services.identity)));
    app.use("/api/v1/admin/documents", createProxyMiddleware(proxyOptions(config.services.identity)));
    app.use("/api/v1/admin/rewards", createProxyMiddleware(proxyOptions(config.services.identity)));
    app.use("/api/v1/admin/incentives", createProxyMiddleware(proxyOptions(config.services.identity)));

    app.use("/api/v1/admin/banners", createProxyMiddleware(proxyOptions(config.services.location)));
    app.use("/api/v1/admin/onboarding", createProxyMiddleware(proxyOptions(config.services.location)));
    app.use("/api/v1/admin/email-templates", createProxyMiddleware(proxyOptions(config.services.location)));

    // Generic dashboard settings (specific /financial & /email-templates upar register hain)
    app.use("/api/v1/admin/settings", createProxyMiddleware(proxyOptions(config.services.identity)));

    // Socket.IO WebSocket & polling proxy to Location Service
    const socketProxy = createProxyMiddleware({
        ...proxyOptions(config.services.location),
        ws: true
    });
    app.use("/socket.io", socketProxy);

    return { socketProxy };
}

module.exports = setupProxies;
