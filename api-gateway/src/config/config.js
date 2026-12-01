require("dotenv").config();

const REQUIRED_ENV = [
    "PORT",
    "IDENTITY_SERVICE_URL",
    "RIDE_SERVICE_URL",
    "LOCATION_SERVICE_URL",
    "PAYMENT_SERVICE_URL",
    "GATEWAY_JWT_VERIFY"
];

const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
if (missing.length) {
    throw new Error(`Missing required API Gateway environment variables: ${missing.join(", ")}`);
}

const port = parseInt(process.env.PORT, 10);
if (!Number.isInteger(port) || port <= 0) {
    throw new Error("PORT must be a valid positive integer");
}

const gatewayJwtVerify = String(process.env.GATEWAY_JWT_VERIFY).trim().toLowerCase();
if (!["optional", "required", "off"].includes(gatewayJwtVerify)) {
    throw new Error("GATEWAY_JWT_VERIFY must be one of: optional, required, off");
}

if (gatewayJwtVerify !== "off" && (!process.env.JWT_SECRET || !process.env.ADMIN_JWT_SECRET)) {
    throw new Error("JWT_SECRET and ADMIN_JWT_SECRET are required when GATEWAY_JWT_VERIFY is enabled");
}

module.exports = {
    port,
    services: {
        identity: process.env.IDENTITY_SERVICE_URL,
        ride: process.env.RIDE_SERVICE_URL,
        location: process.env.LOCATION_SERVICE_URL,
        payment: process.env.PAYMENT_SERVICE_URL
    },
    auth: {
        gatewayJwtVerify,
        jwtSecret: process.env.JWT_SECRET,
        adminJwtSecret: process.env.ADMIN_JWT_SECRET
    }
};
