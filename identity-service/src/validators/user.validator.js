const MAX_EMAIL_LENGTH = 255;
const EMAIL_REGEX = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function normalizeEmail(email) {
    if (email === undefined || email === null) return null;
    const trimmed = String(email).trim().toLowerCase();
    return trimmed === "" ? null : trimmed;
}

function isValidEmail(email) {
    const normalized = normalizeEmail(email);
    if (!normalized) return false;
    if (normalized.length > MAX_EMAIL_LENGTH) return false;
    if (normalized.includes("..")) return false;
    const [localPart] = normalized.split("@");
    if (!localPart || localPart.length > 64) return false;
    return EMAIL_REGEX.test(normalized);
}

module.exports = {
    MAX_EMAIL_LENGTH,
    normalizeEmail,
    isValidEmail
};
