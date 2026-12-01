// Normalizes Pakistani phone numbers to standard E.164: +923XXXXXXXXX
function formatPakistaniPhone(phone) {
    if (!phone) return null;
    let clean = phone.replace(/[^0-9]/g, "");

    // e.g. 03001234567 (11 digits starting with 0) -> 923001234567
    if (clean.length === 11 && clean.startsWith("0")) {
        clean = "92" + clean.slice(1);
    }
    // e.g. 3001234567 (10 digits) -> 923001234567
    else if (clean.length === 10) {
        clean = "92" + clean;
    }
    // e.g. 923001234567 (12 digits)
    else if (clean.length === 12 && clean.startsWith("92")) {
        // already fine
    } else {
        return null;
    }

    return "+" + clean;
}

function isValidOTP(otp) {
    return /^[0-9]{6}$/.test(otp);
}

module.exports = {
    formatPakistaniPhone,
    isValidOTP
};
