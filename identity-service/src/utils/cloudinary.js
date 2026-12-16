// Cloudinary SDK configuration and upload helper for identity-service.
// Credentials come from the server-side environment only (.env / docker-compose).
// Never log credentials, file contents, or Cloudinary secrets.

require("dotenv").config();

const { Readable } = require("stream");
const cloudinary = require("cloudinary").v2;

const REQUIRED_ENV = [
    "CLOUDINARY_CLOUD_NAME",
    "CLOUDINARY_API_KEY",
    "CLOUDINARY_API_SECRET"
];

let configured = false;

/**
 * Reads the three Cloudinary credentials and fails with a clear message if any are missing.
 * The message lists variable NAMES only, never values.
 */
function readCredentials() {
    const missing = REQUIRED_ENV.filter((key) => !String(process.env[key] || "").trim());

    if (missing.length) {
        const err = new Error(
            `Missing required Cloudinary environment variables: ${missing.join(", ")}. ` +
            "Set them in the server .env file (identity-service) and restart the service."
        );
        err.statusCode = 503;
        throw err;
    }

    return {
        cloud_name: String(process.env.CLOUDINARY_CLOUD_NAME).trim(),
        api_key: String(process.env.CLOUDINARY_API_KEY).trim(),
        api_secret: String(process.env.CLOUDINARY_API_SECRET).trim()
    };
}

/**
 * Applies the Cloudinary configuration (idempotent).
 * Called at application startup, and lazily before each upload as a safety net.
 */
function initCloudinary() {
    const credentials = readCredentials();

    if (!configured) {
        cloudinary.config({
            cloud_name: credentials.cloud_name,
            api_key: credentials.api_key,
            api_secret: credentials.api_secret,
            secure: true
        });
        configured = true;
    }

    return credentials;
}

function isConfigured() {
    return configured;
}

/**
 * Streams an in-memory buffer to Cloudinary.
 *
 * @param {Buffer} buffer        file contents (from multer memoryStorage)
 * @param {object} options
 * @param {string} options.folder        Cloudinary folder, e.g. sastisawari/avatars/<userId>
 * @param {string} [options.resourceType] "image" (default) or "raw" for PDFs
 * @param {string} [options.format]       fallback format when Cloudinary does not report one
 * @returns {Promise<{url: string, public_id: string, bytes: number, format: string|null}>}
 */
function uploadBuffer(buffer, { folder, resourceType = "image", format = null } = {}) {
    initCloudinary();

    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        const err = new Error("Cannot upload an empty file.");
        err.statusCode = 400;
        return Promise.reject(err);
    }
    if (!folder) {
        const err = new Error("A Cloudinary upload folder is required.");
        err.statusCode = 500;
        return Promise.reject(err);
    }

    return new Promise((resolve, reject) => {
        const options = {
            folder,
            resource_type: resourceType,
            secure: true,
            overwrite: false,
            use_filename: false,
            unique_filename: true
        };

        const stream = cloudinary.uploader.upload_stream(options, (err, result) => {
            if (err) {
                // Keep the provider error message but mark it as an upstream failure.
                const uploadError = new Error("Cloudinary upload failed. Please try again.");
                uploadError.statusCode = 502;
                uploadError.providerMessage = err.message || "unknown error";
                return reject(uploadError);
            }
            if (!result || !result.secure_url) {
                const uploadError = new Error("Cloudinary did not return a secure URL.");
                uploadError.statusCode = 502;
                return reject(uploadError);
            }

            resolve({
                url: result.secure_url,
                public_id: result.public_id,
                bytes: result.bytes,
                format: result.format || format || null
            });
        });

        stream.on("error", (streamErr) => {
            const uploadError = new Error("Cloudinary upload failed. Please try again.");
            uploadError.statusCode = 502;
            uploadError.providerMessage = streamErr.message || "stream error";
            reject(uploadError);
        });

        Readable.from(buffer).pipe(stream);
    });
}

/**
 * Folder convention:
 *   avatars    -> sastisawari/avatars/<userId>
 *   kyc        -> sastisawari/kyc/<userId>
 *   parcel_pod -> sastisawari/parcel_pod/<userId>
 *   onboarding -> sastisawari/onboarding
 */
function buildFolder(kind, userId) {
    if (kind === "onboarding") {
        return "sastisawari/onboarding";
    }
    if (kind === "parcel_pod") {
        return `sastisawari/parcel_pod/${userId}`;
    }
    if (kind === "freight_cargo" || kind === "freight_pod") {
        return `sastisawari/${kind}/${userId}`;
    }
    const scope = kind === "kyc" ? "kyc" : "avatars";
    return `sastisawari/${scope}/${userId}`;
}

module.exports = {
    REQUIRED_ENV,
    initCloudinary,
    isConfigured,
    uploadBuffer,
    buildFolder
};
