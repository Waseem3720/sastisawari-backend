const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normalizeUuid(value) {
    return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isValidUuid(value) {
    return typeof value === "string" && UUID_REGEX.test(value.trim());
}

function createHttpError(message, statusCode) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

module.exports = {
    normalizeUuid,
    isValidUuid,
    createHttpError
};
