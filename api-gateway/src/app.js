const express = require("express");
const cors = require("cors");
const rateLimiter = require("./middleware/rate-limit.middleware");
const gatewayJwtVerify = require("./middleware/jwt.middleware");
const errorHandler = require("./middleware/error.middleware");
const setupProxies = require("./routes/proxy.routes");
const config = require("./config/config");

const app = express();

app.set("trust proxy", 1);

// Global Gateway Middleware
app.use(cors());
app.use(rateLimiter);
app.use(gatewayJwtVerify);

// Gateway Root Info
app.get("/", (req, res) => {
    res.json({
        success: true,
        service: "sastisawari-api-gateway",
        status: "UP",
        health: "/health",
        api_base: "/api/v1",
        timestamp: new Date().toISOString()
    });
});

// Gateway Health Probe
app.get("/health", (req, res) => {
    res.json({
        service: "sastisawari-api-gateway",
        status: "UP",
        port: config.port,
        timestamp: new Date().toISOString()
    });
});

// Setup Reverse Proxies to Microservices
const { socketProxy } = setupProxies(app);
app.set("socketProxy", socketProxy);

// Clean JSON 404 for unmatched routes
app.use((req, res) => {
    res.status(404).json({
        success: false,
        message: `Route not found: ${req.method} ${req.originalUrl}`
    });
});

// Gateway Error Handler
app.use(errorHandler);

module.exports = app;
