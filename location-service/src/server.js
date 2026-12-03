const http = require("http");
const express = require("express");
const cors = require("cors");
const { Server } = require("socket.io");
require("dotenv").config();

const db = require("./config/db");
const locationRoutes = require("./routes/location.routes");
const sosRoutes = require("./routes/sos.routes");
const chatRoutes = require("./routes/chat.routes");
const telephonyRoutes = require("./routes/telephony.routes");
const cmsRoutes = require("./routes/cms.routes");
const adminRoutes = require("./routes/admin.routes");
const dashboardRoutes = require("./routes/dashboard.routes");
const internalRoutes = require("./routes/internal.routes");
const errorHandler = require("./middleware/error.middleware");
const { initSockets } = require("./sockets/socket.handler");

const PORT = parseInt(process.env.PORT, 10);
if (!Number.isInteger(PORT) || PORT <= 0) {
    throw new Error("PORT must be configured as a valid positive integer in environment variables");
}

const app = express();
const server = http.createServer(app);

// Initialize Socket.IO with CORS
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

initSockets(io);
app.set("io", io);

// Standard Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// Service Health Probe
app.get("/health", async (req, res) => {
    try {
        await db.query("SELECT 1");
        res.json({
            service: "sastisawari-location-service",
            status: "UP",
            database: "UP",
            websockets: "ACTIVE",
            timestamp: new Date().toISOString()
        });
    } catch (err) {
        res.status(503).json({
            service: "sastisawari-location-service",
            status: "DOWN",
            database: "DOWN",
            error: err.message,
            timestamp: new Date().toISOString()
        });
    }
});

// Mount Routes with API Version Prefix
const API_PREFIX = "/api/v1";
app.use(API_PREFIX, locationRoutes);
app.use(API_PREFIX, sosRoutes);
app.use(API_PREFIX, chatRoutes);
app.use(API_PREFIX, telephonyRoutes);
app.use(API_PREFIX, cmsRoutes);
app.use(API_PREFIX, adminRoutes);
app.use(API_PREFIX, dashboardRoutes);

// Internal Microservice Event Bridge (not exposed via API Gateway)
app.use("/internal", internalRoutes);

// Global Error Handler Middleware
app.use(errorHandler);

server.listen(PORT, () => {
    console.log(`Location & Communication Service running on port ${PORT}`);
});

function shutdown(signal) {
    console.log(`Received ${signal}, shutting down Location Service...`);
    io.close(() => {
        server.close(async () => {
            try {
                await db.pool.end();
            } catch (err) {
                console.error("Error closing PostgreSQL pool:", err.message);
            }
            process.exit(0);
        });
    });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

module.exports = { app, server, io };
