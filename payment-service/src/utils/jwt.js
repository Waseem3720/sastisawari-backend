const jwt = require("jsonwebtoken");
require("dotenv").config();

const REQUIRED_JWT_ENV = ["JWT_SECRET", "ADMIN_JWT_SECRET"];
const missing = REQUIRED_JWT_ENV.filter((key) => !process.env[key]);
if (missing.length) {
    throw new Error(`Missing required JWT environment variables: ${missing.join(", ")}`);
}

const JWT_SECRET = process.env.JWT_SECRET;
const ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET;

function verifyToken(token) {
    return jwt.verify(token, JWT_SECRET);
}

function verifyAdminToken(token) {
    return jwt.verify(token, ADMIN_JWT_SECRET);
}

module.exports = {
    verifyToken,
    verifyAdminToken
};
