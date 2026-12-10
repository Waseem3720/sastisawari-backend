const express = require("express");
const router = express.Router();
const multer = require("multer");
const authMiddleware = require("../middleware/auth.middleware");
const { adminAuthMiddleware } = require("../middleware/role.middleware");
const MediaController = require("../controllers/media.controller");
const {
    MAX_UPLOAD_BYTES,
    IMAGE_MIME_TYPES,
    PDF_MIME_TYPE,
    normalizeMimeType,
    extensionOf
} = require("../utils/mediaValidation");

const ALLOWED_EXTENSIONS = ["jpg", "jpeg", "png", "webp", "pdf"];
const GENERIC_ALLOWED_MIME = [...IMAGE_MIME_TYPES, PDF_MIME_TYPE];

// Memory storage: the buffer is streamed straight to Cloudinary and never written to disk.
const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: MAX_UPLOAD_BYTES,
        files: 1
    },
    fileFilter(req, file, cb) {
        const declared = normalizeMimeType(file.mimetype);
        const extension = extensionOf(file.originalname);

        if (!GENERIC_ALLOWED_MIME.includes(declared) || !ALLOWED_EXTENSIONS.includes(extension)) {
            const err = new Error("Unsupported file type. Allowed: JPEG, PNG, WebP (and PDF for police_certificate).");
            err.statusCode = 400;
            return cb(err);
        }

        return cb(null, true);
    }
});

function handleSingleFileUpload(req, res, next) {
    upload.single("file")(req, res, (err) => {
        if (MediaController.handleUploadError(req, res, err)) return;
        next();
    });
}

// Authenticated only (no driver-role gate): users must be able to upload during onboarding,
// before switching their primary_role to driver. Folders are scoped by req.user.id.
router.post(
    "/media/upload",
    authMiddleware,
    handleSingleFileUpload,
    MediaController.upload
);

// Admin only: dashboard media uploads (e.g. onboarding screen slides -> sastisawari/onboarding).
router.post(
    "/admin/media/upload",
    adminAuthMiddleware,
    handleSingleFileUpload,
    MediaController.adminUpload
);

module.exports = router;
