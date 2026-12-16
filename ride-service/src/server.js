const express = require("express");
const cors = require("cors");
require("dotenv").config();

const db = require("./config/db");
const identityDb = require("./config/identityDb");
const paymentDb = require("./config/paymentDb");
const rideRoutes = require("./routes/ride.routes");
const offerRoutes = require("./routes/offer.routes");
const supportRoutes = require("./routes/support.routes");
const cabRoutes = require("./routes/cab.routes");
const intercityRoutes = require("./routes/intercity.routes");
const parcelRoutes = require("./routes/parcel.routes");
const rentalRoutes = require("./routes/rental.routes");
const freightRoutes = require("./routes/freight.routes");
const adminRoutes = require("./routes/admin.routes");
const dashboardRoutes = require("./routes/dashboard.routes");
const internalRoutes = require("./routes/internal.routes");
const errorHandler = require("./middleware/error.middleware");
const SettlementModel = require("./models/settlement.model");
const CabModel = require("./models/cab.model");
const IntercityModel = require("./models/intercity.model");
const ParcelModel = require("./models/parcel.model");
const RentalModel = require("./models/rental.model");
const FreightModel = require("./models/freight.model");
const ServiceModel = require("./models/service.model");
const settlementWorker = require("./workers/settlementWorker");

const PORT = parseInt(process.env.PORT, 10);
if (!Number.isInteger(PORT) || PORT <= 0) {
    throw new Error("PORT must be configured as a valid positive integer in environment variables");
}

const app = express();

// Standard Middleware
app.use(cors());
app.use(express.json());

// Service Health Probe
app.get("/health", async (req, res) => {
    try {
        await db.query("SELECT 1");
        res.json({
            service: "sastisawari-ride-service",
            status: "UP",
            database: "UP",
            timestamp: new Date().toISOString()
        });
    } catch (err) {
        res.status(503).json({
            service: "sastisawari-ride-service",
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
app.use(API_PREFIX, rideRoutes);
app.use(API_PREFIX, offerRoutes);
app.use(API_PREFIX, supportRoutes);
app.use(API_PREFIX, cabRoutes);
app.use(API_PREFIX, intercityRoutes);
app.use(API_PREFIX, parcelRoutes);
app.use(API_PREFIX, rentalRoutes);
app.use(API_PREFIX, freightRoutes);
app.use(API_PREFIX, adminRoutes);
app.use(API_PREFIX, dashboardRoutes);

// Global Error Handler Middleware
app.use(errorHandler);

const server = app.listen(PORT, () => {
    console.log(`Ride Service running on port ${PORT}`);
    SettlementModel.ensureTable()
        .then(() => CabModel.ensureTables())
        .then(() => IntercityModel.ensureTables())
        .then(() => ParcelModel.ensureTables())
        .then(() => RentalModel.ensureTables())
        .then(() => FreightModel.ensureTables())
        .then(() => ServiceModel.ensureDefaultServices())
        .then(() => settlementWorker.start())
        .catch((err) => {
            console.error("Failed to initialize ride_settlements/intercity tables or worker:", err.message);
        });
});

let shuttingDown = false;
function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down Ride Service...`);
    settlementWorker.stop();
    server.close(async () => {
        const pools = [db.pool.end(), identityDb.pool.end()];
        if (paymentDb.pool) pools.push(paymentDb.pool.end());
        const results = await Promise.allSettled(pools);
        for (const result of results) {
            if (result.status === "rejected") {
                console.error("Error closing PostgreSQL pool:", result.reason?.message || result.reason);
            }
        }
        process.exit(0);
    });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

module.exports = app;
