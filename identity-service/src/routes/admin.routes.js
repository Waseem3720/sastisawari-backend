const express = require("express");
const router = express.Router();
const AdminController = require("../controllers/admin.controller");
const { adminAuthMiddleware } = require("../middleware/role.middleware");

// Admin Authentication
router.post("/admin/auth/login", AdminController.login);

// Driver Management & Verification Gate
router.get("/admin/drivers", adminAuthMiddleware, AdminController.listDrivers);
router.get("/admin/drivers/:id", adminAuthMiddleware, AdminController.getDriverDetail);
router.post("/admin/drivers/:id/verify", adminAuthMiddleware, AdminController.verifyDriver);
router.post("/admin/drivers/:id/documents/:docId/verify", adminAuthMiddleware, AdminController.verifyDriverDocument);
router.post("/admin/drivers/:id/toggle-status", adminAuthMiddleware, AdminController.toggleDriverStatus);

// Customer Management
router.get("/admin/customers", adminAuthMiddleware, AdminController.listCustomers);

// Multi-Level Referral Tree Inspection
router.get("/admin/referrals/tree/:driverUserId", adminAuthMiddleware, AdminController.getReferralHierarchy);

// RBAC & Employee Management
router.get("/admin/roles", adminAuthMiddleware, AdminController.getRoles);
router.put("/admin/roles/:id/permissions", adminAuthMiddleware, AdminController.updateRolePermissions);
router.post("/admin/employees", adminAuthMiddleware, AdminController.createEmployee);

module.exports = router;
