const express = require("express");
const cors = require("cors");
require("dotenv").config();

const db = require("./config/db");
const identityDb = require("./config/identityDb");
const rideDb = require("./config/rideDb");
const walletRoutes = require("./routes/wallet.routes");
const subscriptionRoutes = require("./routes/subscription.routes");
const payoutRoutes = require("./routes/payout.routes");
const loyaltyRoutes = require("./routes/loyalty.routes");
const adminRoutes = require("./routes/admin.routes");
const dashboardRoutes = require("./routes/dashboard.routes");
const errorHandler = require("./middleware/error.middleware");

const PORT = parseInt(process.env.PORT, 10);
if (!Number.isInteger(PORT) || PORT <= 0) {
    throw new Error("PORT must be configured as a valid positive integer in environment variables");
}

const app = express();

// Standard Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// Service Health Probe
app.get("/health", async (req, res) => {
    try {
        await db.query("SELECT 1");
        res.json({
            service: "sastisawari-payment-service",
            status: "UP",
            database: "UP",
            timestamp: new Date().toISOString()
        });
    } catch (err) {
        res.status(503).json({
            service: "sastisawari-payment-service",
            status: "DOWN",
            database: "DOWN",
            error: err.message,
            timestamp: new Date().toISOString()
        });
    }
});

// Mount Routes with API Version Prefix
const API_PREFIX = "/api/v1";
app.use(API_PREFIX, walletRoutes);
app.use(API_PREFIX, subscriptionRoutes);
app.use(API_PREFIX, payoutRoutes);
app.use(API_PREFIX, loyaltyRoutes);
app.use(API_PREFIX, adminRoutes);
app.use(API_PREFIX, dashboardRoutes);

// Global Error Handler Middleware
app.use(errorHandler);

const server = app.listen(PORT, () => {
    console.log(`Payment Service running on port ${PORT}`);
});

function shutdown(signal) {
    console.log(`Received ${signal}, shutting down Payment Service...`);
    server.close(async () => {
        try {
            await Promise.all([
                db.pool.end(),
                ...(identityDb.pool ? [identityDb.pool.end()] : []),
                ...(rideDb.pool ? [rideDb.pool.end()] : [])
            ]);
        } catch (err) {
            console.error("Error closing PostgreSQL pool:", err.message);
        }
        process.exit(0);
    });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

module.exports = app;
