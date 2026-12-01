const express = require("express");
const router = express.Router();
const AdminLocationController = require("../controllers/admin.controller");
const { adminAuthMiddleware } = require("../middleware/auth.middleware");

// Admin Live Map, Push Notifications & Email Templates
router.get("/admin/drivers/online-map", adminAuthMiddleware, AdminLocationController.getOnlineMap);
router.post("/admin/notifications/push", adminAuthMiddleware, AdminLocationController.broadcastPush);
router.post("/admin/notifications/push/:id/resend", adminAuthMiddleware, AdminLocationController.resendPush);
router.get("/admin/settings/email-templates", adminAuthMiddleware, AdminLocationController.getEmailTemplates);

module.exports = router;
