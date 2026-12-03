const crypto = require("crypto");

const PREFIX = "enc:v1:";

function getMasterKey() {
    const raw = String(process.env.SETTINGS_ENCRYPTION_KEY || "").trim();
    if (raw.length < 16) {
        const err = new Error(
            "SETTINGS_ENCRYPTION_KEY (at least 16 characters) must be configured in deployment environment variables"
        );
        err.statusCode = 503;
        throw err;
    }
    if (/^[0-9a-f]{64}$/i.test(raw)) {
        return Buffer.from(raw, "hex");
    }
    return crypto.createHash("sha256").update(raw, "utf8").digest();
}

function isEncrypted(value) {
    return typeof value === "string" && value.startsWith(PREFIX);
}

function isMaskedPlaceholder(value) {
    if (value === undefined || value === null) return true;
    const str = String(value).trim();
    return str === "" || /^[•*]+$/.test(str);
}

function encryptSecret(plaintext) {
    if (plaintext === undefined || plaintext === null || plaintext === "") return "";
    const str = String(plaintext);
    if (isEncrypted(str)) return str;

    const key = getMasterKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(str, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();

    return `${PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
}

function decryptSecret(stored) {
    if (stored === undefined || stored === null || stored === "") return "";
    const str = String(stored);
    if (!isEncrypted(str)) return str;

    const parts = str.slice(PREFIX.length).split(":");
    if (parts.length !== 3) {
        throw new Error("Malformed encrypted credential payload");
    }
    const [ivB64, tagB64, dataB64] = parts;
    const key = getMasterKey();
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));
    try {
        const plain = Buffer.concat([
            decipher.update(Buffer.from(dataB64, "base64")),
            decipher.final()
        ]);
        return plain.toString("utf8");
    } catch {
        throw new Error("Failed to decrypt stored credential (check SETTINGS_ENCRYPTION_KEY)");
    }
}

module.exports = {
    isEncrypted,
    isMaskedPlaceholder,
    encryptSecret,
    decryptSecret
};
