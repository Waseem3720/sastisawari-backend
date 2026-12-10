const { success, error } = require("../utils/response");
const { uploadBuffer, buildFolder } = require("../utils/cloudinary");
const {
    ALLOWED_DOCUMENT_TYPES,
    UPLOAD_KINDS,
    ADMIN_UPLOAD_KINDS,
    validateUploadFile
} = require("../utils/mediaValidation");

const MediaController = {
    // POST /api/v1/media/upload  (multipart/form-data, field: file)
    // Avatars: kind=avatar
    // KYC docs: kind=kyc + document_type=<doc_type_enum value>
    // No database writes happen here: a failed upload can never create a partial record.
    async upload(req, res) {
        try {
            const kind = String((req.body && req.body.kind) || "").trim().toLowerCase();

            if (!UPLOAD_KINDS.includes(kind)) {
                return error(res, `Invalid kind. Allowed values: ${UPLOAD_KINDS.join(", ")}.`, 400);
            }

            let documentType = null;
            if (kind === "kyc") {
                documentType = String((req.body && req.body.document_type) || "").trim().toLowerCase();

                if (!documentType) {
                    return error(
                        res,
                        `document_type is required for KYC uploads. Allowed values: ${ALLOWED_DOCUMENT_TYPES.join(", ")}.`,
                        400
                    );
                }
                if (!ALLOWED_DOCUMENT_TYPES.includes(documentType)) {
                    return error(res, `Invalid document_type. Allowed values: ${ALLOWED_DOCUMENT_TYPES.join(", ")}.`, 400);
                }
            }

            const validation = validateUploadFile(req.file, { kind, documentType });
            if (!validation.ok) {
                return error(res, validation.message, validation.status);
            }

            const uploaded = await uploadBuffer(req.file.buffer, {
                folder: buildFolder(kind, req.user.id),
                resourceType: validation.resourceType,
                format: validation.extension
            });

            return success(res, "File uploaded successfully", {
                url: uploaded.url,
                public_id: uploaded.public_id,
                bytes: uploaded.bytes,
                format: uploaded.format
            });
        } catch (err) {
            if (err && err.statusCode) {
                return error(res, err.message, err.statusCode);
            }
            return error(res, "Upload failed. Please try again.", 502);
        }
    },

    // POST /api/v1/admin/media/upload  (multipart/form-data, field: file, Admin only)
    // Used by Dashboard Onboarding slides -> Cloudinary folder sastisawari/onboarding
    async adminUpload(req, res) {
        try {
            const rawKind = req.body && req.body.kind !== undefined ? String(req.body.kind).trim().toLowerCase() : "onboarding";
            const kind = rawKind || "onboarding";

            if (!ADMIN_UPLOAD_KINDS.includes(kind)) {
                return error(res, `Invalid kind. Allowed values: ${ADMIN_UPLOAD_KINDS.join(", ")}.`, 400);
            }

            const validation = validateUploadFile(req.file, { kind });
            if (!validation.ok) {
                return error(res, validation.message, validation.status);
            }

            const uploaded = await uploadBuffer(req.file.buffer, {
                folder: buildFolder(kind),
                resourceType: validation.resourceType,
                format: validation.extension
            });

            return success(res, "File uploaded successfully", {
                url: uploaded.url,
                public_id: uploaded.public_id,
                bytes: uploaded.bytes,
                format: uploaded.format
            });
        } catch (err) {
            if (err && err.statusCode) {
                return error(res, err.message, err.statusCode);
            }
            return error(res, "Upload failed. Please try again.", 502);
        }
    },

    // Translates multer errors (size limit, unexpected field) into the standard error envelope.
    handleUploadError(req, res, err) {
        if (!err) return false;
        if (err.code === "LIMIT_FILE_SIZE") {
            error(res, "File is too large. Maximum allowed size is 5 MB.", 413);
            return true;
        }
        if (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE") {
            error(res, "Send exactly one file in the multipart field 'file'.", 400);
            return true;
        }
        if (err.statusCode) {
            error(res, err.message, err.statusCode);
            return true;
        }
        error(res, "Upload failed. Please try again.", 400);
        return true;
    }
};

module.exports = MediaController;
