// Shared validation helpers for avatar and driver KYC document uploads.
// File type is verified from the file signature, not from the client-supplied MIME type alone.

require("dotenv").config();

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB

// Mirrors the doc_type_enum in identity-service/database/schema.sql
const ALLOWED_DOCUMENT_TYPES = [
    "cnic_front",
    "cnic_back",
    "license_front",
    "license_back",
    "registration_front",
    "registration_back",
    "police_certificate",
    "profile_photo"
];

const UPLOAD_KINDS = ["avatar", "kyc", "parcel_pod", "freight_cargo", "freight_pod"];
const ADMIN_UPLOAD_KINDS = ["onboarding"];

const PDF_MIME_TYPE = "application/pdf";
const IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"];

const EXTENSIONS_BY_MIME = {
    "image/jpeg": ["jpg", "jpeg"],
    "image/png": ["png"],
    "image/webp": ["webp"],
    "application/pdf": ["pdf"]
};

// Some browsers/OS combinations report these aliases for JPEG.
const MIME_ALIASES = {
    "image/jpg": "image/jpeg",
    "image/pjpeg": "image/jpeg"
};

const PDF_ALLOWED_DOCUMENT_TYPES = ["police_certificate"];

const CLOUDINARY_DELIVERY_HOST = "res.cloudinary.com";

function normalizeMimeType(value) {
    const mime = String(value || "").trim().toLowerCase();
    return MIME_ALIASES[mime] || mime;
}

function extensionOf(filename) {
    const name = String(filename || "").trim().toLowerCase();
    const index = name.lastIndexOf(".");
    if (index <= 0 || index === name.length - 1) return "";
    return name.slice(index + 1);
}

function bufferStartsWith(buffer, bytes, offset = 0) {
    if (buffer.length < offset + bytes.length) return false;
    for (let i = 0; i < bytes.length; i += 1) {
        if (buffer[offset + i] !== bytes[i]) return false;
    }
    return true;
}

/**
 * Inspect magic bytes. Returns the detected MIME type, or null when unrecognised.
 */
function detectFileType(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

    if (bufferStartsWith(buffer, [0xff, 0xd8, 0xff])) return "image/jpeg";
    if (bufferStartsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
    if (bufferStartsWith(buffer, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf";
    if (
        bufferStartsWith(buffer, [0x52, 0x49, 0x46, 0x46]) && // "RIFF"
        bufferStartsWith(buffer, [0x57, 0x45, 0x42, 0x50], 8) // "WEBP"
    ) {
        return "image/webp";
    }

    return null;
}

function allowedMimeTypesFor({ kind, documentType }) {
    if (["avatar", "onboarding", "parcel_pod", "freight_cargo", "freight_pod"].includes(kind)) {
        return [...IMAGE_MIME_TYPES];
    }
    if (kind === "kyc" && PDF_ALLOWED_DOCUMENT_TYPES.includes(documentType)) {
        return [...IMAGE_MIME_TYPES, PDF_MIME_TYPE];
    }
    return [...IMAGE_MIME_TYPES];
}

/**
 * Full server-side validation of an uploaded file.
 * Order: presence -> size -> declared MIME -> extension -> signature -> content/mime agreement.
 */
function validateUploadFile(file, { kind, documentType = null } = {}) {
    if (!file) {
        return { ok: false, status: 400, message: "No file uploaded. Send the file in the multipart field 'file'." };
    }
    if (!Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
        return { ok: false, status: 400, message: "Uploaded file is empty." };
    }
    if (file.size > MAX_UPLOAD_BYTES) {
        return { ok: false, status: 413, message: `File is too large. Maximum allowed size is ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB.` };
    }

    const declaredMime = normalizeMimeType(file.mimetype);
    const allowed = allowedMimeTypesFor({ kind, documentType });

    if (!declaredMime || !allowed.includes(declaredMime)) {
        return {
            ok: false,
            status: 400,
            message: `Unsupported file type. Allowed types: ${allowed.join(", ")}.`
        };
    }

    const extension = extensionOf(file.originalname);
    if (!extension || !(EXTENSIONS_BY_MIME[declaredMime] || []).includes(extension)) {
        return {
            ok: false,
            status: 400,
            message: `File extension does not match the declared type. Allowed extensions: ${(EXTENSIONS_BY_MIME[declaredMime] || []).join(", ")}.`
        };
    }

    const detectedMime = detectFileType(file.buffer);
    if (!detectedMime) {
        return {
            ok: false,
            status: 400,
            message: "File content is not a valid JPEG, PNG, WebP or PDF file."
        };
    }
    if (detectedMime !== declaredMime) {
        return {
            ok: false,
            status: 400,
            message: "File content does not match the declared file type."
        };
    }

    return {
        ok: true,
        mimeType: detectedMime,
        extension,
        resourceType: detectedMime === PDF_MIME_TYPE ? "raw" : "image"
    };
}

/**
 * Persisted media URLs must be HTTPS and served from the project's Cloudinary cloud.
 */
function isValidCloudinaryUrl(value) {
    if (typeof value !== "string") return false;

    const candidate = value.trim();
    if (!candidate || candidate.length > 500) return false;

    let parsed;
    try {
        parsed = new URL(candidate);
    } catch {
        return false;
    }

    if (parsed.protocol !== "https:") return false;
    if (parsed.hostname !== CLOUDINARY_DELIVERY_HOST) return false;
    if (!parsed.pathname || parsed.pathname === "/") return false;

    const cloudName = String(process.env.CLOUDINARY_CLOUD_NAME || "").trim();
    if (cloudName && !parsed.pathname.startsWith(`/${cloudName}/`)) return false;

    return true;
}

/**
 * Calendar-aware YYYY-MM-DD validation for expiry dates.
 */
function isValidIsoDate(value) {
    if (typeof value !== "string") return false;

    const candidate = value.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(candidate)) return false;

    const [year, month, day] = candidate.split("-").map((part) => parseInt(part, 10));
    if (month < 1 || month > 12 || day < 1 || day > 31) return false;

    const date = new Date(Date.UTC(year, month - 1, day));
    return (
        date.getUTCFullYear() === year &&
        date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day
    );
}

module.exports = {
    MAX_UPLOAD_BYTES,
    ALLOWED_DOCUMENT_TYPES,
    UPLOAD_KINDS,
    ADMIN_UPLOAD_KINDS,
    CLOUDINARY_DELIVERY_HOST,
    IMAGE_MIME_TYPES,
    PDF_MIME_TYPE,
    normalizeMimeType,
    extensionOf,
    detectFileType,
    allowedMimeTypesFor,
    validateUploadFile,
    isValidCloudinaryUrl,
    isValidIsoDate
};
