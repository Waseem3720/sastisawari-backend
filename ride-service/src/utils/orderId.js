const crypto = require("crypto");

// Generates human-readable order ID: e.g. ORD-2026-8942
function generateOrderId(prefix = "ORD") {
    const year = new Date().getFullYear();
    const random = Math.floor(1000 + Math.random() * 9000);
    return `${prefix}-${year}-${random}`;
}

// 6-digit Ride Start OTP (RIDE-5 / DARR-3)
function generateRideOTP() {
    return Math.floor(100000 + Math.random() * 900000).toString();
}

// 4-digit Parcel Handover PIN (Passenger.md PAR-4)
function generateParcelPIN() {
    return Math.floor(1000 + Math.random() * 9000).toString();
}

module.exports = {
    generateOrderId,
    generateRideOTP,
    generateParcelPIN
};
