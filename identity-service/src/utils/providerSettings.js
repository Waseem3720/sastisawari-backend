const db = require("../config/db");
const { encryptSecret, decryptSecret, isMaskedPlaceholder } = require("./secretCrypto");

const SECRET_FIELDS_BY_KEY = {
    "sasti-sawari-whatsapp-otp": ["accessToken"],
    "sasti-sawari-smtp-settings": ["password"],
    "sasti-sawari-map-settings": ["mapboxToken", "googleKey", "googleServerKey"],
    "sasti-sawari-general-settings": ["clientSecret"]
};

function pascalCase(field) {
    return field ? field[0].toUpperCase() + field.slice(1) : "";
}

function getSecretFields(key) {
    return SECRET_FIELDS_BY_KEY[key] || [];
}

function sanitizeSettingForAdmin(key, rawValue) {
    const value = rawValue && typeof rawValue === "object" ? { ...rawValue } : {};
    const secretFields = getSecretFields(key);
    for (const field of secretFields) {
        const hasVal = Boolean(value[field]);
        value[`has${pascalCase(field)}`] = hasVal;
        value[`has_${field}`] = hasVal;
        value[field] = "";
    }
    return value;
}

function prepareSettingForSave(key, incomingValue, existingValue) {
    const incoming = incomingValue && typeof incomingValue === "object" ? { ...incomingValue } : {};
    const existing = existingValue && typeof existingValue === "object" ? existingValue : {};
    const secretFields = getSecretFields(key);

    // Strip UI helper flags before persistence
    for (const field of secretFields) {
        delete incoming[`has${pascalCase(field)}`];
        delete incoming[`has_${field}`];
    }

    const merged = { ...existing, ...incoming };
    for (const field of secretFields) {
        if (incoming[`clear_${field}`] === true) {
            merged[field] = "";
            delete merged[`clear_${field}`];
            continue;
        }
        delete merged[`clear_${field}`];

        if (isMaskedPlaceholder(incoming[field])) {
            merged[field] = existing[field] || "";
        } else {
            merged[field] = encryptSecret(String(incoming[field]).trim());
        }
    }
    return merged;
}

function decryptSettingObject(key, rawValue) {
    const value = rawValue && typeof rawValue === "object" ? { ...rawValue } : {};
    for (const field of getSecretFields(key)) {
        if (value[field]) {
            value[field] = decryptSecret(value[field]);
        }
    }
    return value;
}

async function getRawSetting(key) {
    const res = await db.query("SELECT value, updated_at FROM dashboard_settings WHERE key = $1 LIMIT 1", [key]);
    return res.rows[0] || null;
}

async function loadDecryptedSetting(key) {
    const row = await getRawSetting(key);
    if (!row || !row.value) return null;
    return {
        ...decryptSettingObject(key, row.value),
        updated_at: row.updated_at
    };
}

async function saveEncryptedSetting(key, incomingValue) {
    const existingRow = await getRawSetting(key);
    const prepared = prepareSettingForSave(key, incomingValue, existingRow?.value || {});
    const res = await db.query(
        `INSERT INTO dashboard_settings (key, value, updated_at)
         VALUES ($1, $2::jsonb, CURRENT_TIMESTAMP)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP
         RETURNING value, updated_at`,
        [key, JSON.stringify(prepared)]
    );
    return sanitizeSettingForAdmin(key, res.rows[0].value);
}

async function recordTestResult(key, { ok, message }) {
    const diagnostics = {
        last_tested_at: new Date().toISOString(),
        last_test_status: ok ? "connected" : "failed",
        last_test_error: ok ? null : String(message || "Connection test failed")
    };
    await db.query(
        `INSERT INTO dashboard_settings (key, value, updated_at)
         VALUES ($1, $2::jsonb, CURRENT_TIMESTAMP)
         ON CONFLICT (key) DO UPDATE SET
            value = dashboard_settings.value || $2::jsonb,
            updated_at = CURRENT_TIMESTAMP`,
        [key, JSON.stringify(diagnostics)]
    );
    return diagnostics;
}

module.exports = {
    SECRET_FIELDS_BY_KEY,
    sanitizeSettingForAdmin,
    prepareSettingForSave,
    decryptSettingObject,
    getRawSetting,
    loadDecryptedSetting,
    saveEncryptedSetting,
    recordTestResult
};
