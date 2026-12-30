const jwt = require("jsonwebtoken");
require("dotenv").config();

const REQUIRED_JWT_ENV = ["JWT_SECRET", "JWT_EXPIRES", "ADMIN_JWT_SECRET", "ADMIN_JWT_EXPIRES"];
const missing = REQUIRED_JWT_ENV.filter((key) => !process.env[key]);
if (missing.length) {
    throw new Error(`Missing required JWT environment variables: ${missing.join(", ")}`);
}

const JWT_SECRET = process.env.JWT_SECRET;
const JWT_EXPIRES = process.env.JWT_EXPIRES;
const ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET;
const ADMIN_JWT_EXPIRES = process.env.ADMIN_JWT_EXPIRES;

const INTERNAL_ISSUER = "sastisawari-identity-service";
const INTERNAL_ISSUERS = [
    "sastisawari-ride-service",
    "sastisawari-location-service",
    "sastisawari-identity-service"
];
const INTERNAL_AUDIENCE = "sastisawari-internal";

function generateToken(payload, expiresIn = JWT_EXPIRES) {
    return jwt.sign(payload, JWT_SECRET, { expiresIn });
}

function verifyToken(token) {
    return jwt.verify(token, JWT_SECRET);
}

function generateAdminToken(payload, expiresIn = ADMIN_JWT_EXPIRES) {
    return jwt.sign(payload, ADMIN_JWT_SECRET, { expiresIn });
}

function verifyAdminToken(token) {
    return jwt.verify(token, ADMIN_JWT_SECRET);
}

function signInternalServiceToken() {
    return jwt.sign(
        { internal_service: "identity-service" },
        ADMIN_JWT_SECRET,
        {
            issuer: INTERNAL_ISSUER,
            audience: INTERNAL_AUDIENCE,
            expiresIn: "60s"
        }
    );
}

function verifyInternalServiceToken(token) {
    return jwt.verify(token, ADMIN_JWT_SECRET, {
        issuer: INTERNAL_ISSUERS,
        audience: INTERNAL_AUDIENCE
    });
}

module.exports = {
    generateToken,
    verifyToken,
    generateAdminToken,
    verifyAdminToken,
    signInternalServiceToken,
    verifyInternalServiceToken
};
