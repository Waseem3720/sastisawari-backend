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

// Gateway Error Handler
app.use(errorHandler);

module.exports = app;
