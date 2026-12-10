const express = require("express");
const cors = require("cors");
require("dotenv").config();

const db = require("./config/db");
const paymentDb = require("./config/paymentDb");
const DriverModel = require("./models/driver.model");
const authRoutes = require("./routes/auth.routes");
const userRoutes = require("./routes/user.routes");
const driverRoutes = require("./routes/driver.routes");
const vehicleRoutes = require("./routes/vehicle.routes");
const mediaRoutes = require("./routes/media.routes");
const adminRoutes = require("./routes/admin.routes");
const dashboardRoutes = require("./routes/dashboard.routes");
const dashboardCoreRoutes = require("./routes/dashboard.core.routes");
const internalRoutes = require("./routes/internal.routes");
const errorHandler = require("./middleware/error.middleware");
const { initCloudinary } = require("./utils/cloudinary");

const PORT = parseInt(process.env.PORT, 10);
if (!Number.isInteger(PORT) || PORT <= 0) {
    throw new Error("PORT must be configured as a valid positive integer in environment variables");
}

// Validate Cloudinary credentials at startup so misconfiguration fails fast.
// The error lists missing variable NAMES only (never values).
// Uploads are served by this service, so a missing credential means no uploads can work.
initCloudinary();

const app = express();

// Standard Middleware
app.use(cors());
app.use(express.json());

// Service Health Probe
app.get("/health", async (req, res) => {
    try {
        await db.query("SELECT 1");
        res.json({
            service: "sastisawari-identity-service",
            status: "UP",
            database: "UP",
            timestamp: new Date().toISOString()
        });
    } catch (err) {
        res.status(503).json({
            service: "sastisawari-identity-service",
            status: "DOWN",
            database: "DOWN",
            error: err.message,
            timestamp: new Date().toISOString()
        });
    }
});

// Mount Routes with API Version Prefix
const API_PREFIX = "/api/v1";
app.use("/", internalRoutes);
app.use(API_PREFIX, authRoutes);
app.use(API_PREFIX, userRoutes);
app.use(API_PREFIX, driverRoutes);
app.use(API_PREFIX, mediaRoutes);
app.use(API_PREFIX, vehicleRoutes);
app.use(API_PREFIX, adminRoutes);
app.use(API_PREFIX, dashboardRoutes);
app.use(API_PREFIX, dashboardCoreRoutes);

// Global Error Handler Middleware
app.use(errorHandler);

const server = app.listen(PORT, () => {
    console.log(`Identity Service running on port ${PORT}`);
    DriverModel.reconcilePendingWalletSyncs().catch((err) => {
        console.warn("Initial pending wallet threshold reconciliation skipped:", err.message);
    });
});

const walletSyncSweepTimer = setInterval(() => {
    DriverModel.reconcilePendingWalletSyncs().catch(() => {});
}, 60000);
if (typeof walletSyncSweepTimer.unref === "function") {
    walletSyncSweepTimer.unref();
}

function shutdown(signal) {
    console.log(`Received ${signal}, shutting down Identity Service...`);
    clearInterval(walletSyncSweepTimer);
    DriverModel.stopPendingWalletSyncTimers();
    server.close(async () => {
        try {
            await Promise.all([
                db.pool.end(),
                ...(paymentDb.pool ? [paymentDb.pool.end()] : [])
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
