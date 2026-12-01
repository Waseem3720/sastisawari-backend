const bcrypt = require("bcryptjs");
const crypto = require("crypto");

async function hashPassword(plainPassword) {
    const salt = await bcrypt.genSalt(10);
    return bcrypt.hash(plainPassword, salt);
}

async function comparePassword(plainPassword, hashedPassword) {
    return bcrypt.compare(plainPassword, hashedPassword);
}

function generateReferralCode(prefix = "SW") {
    const randomHex = crypto.randomBytes(3).toString("hex").toUpperCase();
    return `${prefix}${randomHex}`;
}

module.exports = {
    hashPassword,
    comparePassword,
    generateReferralCode
};
