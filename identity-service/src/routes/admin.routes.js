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
router.post("/admin/drivers/:id/bank/verify", adminAuthMiddleware, AdminController.verifyDriverBank);
router.get("/admin/drivers/:id/achievements", adminAuthMiddleware, AdminController.getDriverAchievements);
router.post("/admin/drivers/:id/toggle-status", adminAuthMiddleware, AdminController.toggleDriverStatus);

// Achievement & Performance Badges Management
router.get("/admin/rewards/badges", adminAuthMiddleware, AdminController.listBadges);
router.put("/admin/rewards/badges/system", adminAuthMiddleware, AdminController.updateBadgeSystem);
router.post("/admin/rewards/badges", adminAuthMiddleware, AdminController.createBadge);
router.put("/admin/rewards/badges/:id", adminAuthMiddleware, AdminController.updateBadge);
router.delete("/admin/rewards/badges/:id", adminAuthMiddleware, AdminController.deleteBadge);

// Customer Management
router.get("/admin/customers", adminAuthMiddleware, AdminController.listCustomers);
router.get("/admin/customers/:id", adminAuthMiddleware, AdminController.getCustomerDetail);
router.put("/admin/customers/:id", adminAuthMiddleware, AdminController.updateCustomer);
router.delete("/admin/customers/:id", adminAuthMiddleware, AdminController.deleteCustomer);
router.post("/admin/customers/:id/toggle-active", adminAuthMiddleware, AdminController.toggleCustomerActive);
router.post("/admin/customers/:id/wallet/topup", adminAuthMiddleware, AdminController.topUpCustomerWallet);
router.post("/admin/customers/:id/points/add", adminAuthMiddleware, AdminController.addCustomerLoyaltyPoints);
router.post("/admin/customers/:id/points/convert", adminAuthMiddleware, AdminController.convertCustomerLoyaltyPoints);

// Multi-Level Referral Tree Inspection
router.get("/admin/referrals/tree/:driverUserId", adminAuthMiddleware, AdminController.getReferralHierarchy);

// RBAC & Employee Management
router.get("/admin/roles", adminAuthMiddleware, AdminController.getRoles);
router.post("/admin/roles", adminAuthMiddleware, AdminController.createRole);
router.put("/admin/roles/:id", adminAuthMiddleware, AdminController.updateRole);
router.put("/admin/roles/:id/permissions", adminAuthMiddleware, AdminController.updateRolePermissions);
router.post("/admin/employees", adminAuthMiddleware, AdminController.createEmployee);

module.exports = router;
