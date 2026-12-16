const express = require("express");
const router = express.Router();
const { RentalController } = require("../controllers/rental.controller");
const { authMiddleware, adminAuthMiddleware } = require("../middleware/auth.middleware");

// Admin Rental Packages (canonical /admin/rental-packages AND dashboard alias /admin/rental/packages)
router.get("/admin/rental-packages", adminAuthMiddleware, RentalController.adminListPackages);
router.post("/admin/rental-packages", adminAuthMiddleware, RentalController.adminCreatePackage);
router.put("/admin/rental-packages/:id", adminAuthMiddleware, RentalController.adminUpdatePackage);
router.delete("/admin/rental-packages/:id", adminAuthMiddleware, RentalController.adminDeletePackage);

router.get("/admin/rental/packages", adminAuthMiddleware, RentalController.adminListPackages);
router.post("/admin/rental/packages", adminAuthMiddleware, RentalController.adminCreatePackage);
router.put("/admin/rental/packages/:id", adminAuthMiddleware, RentalController.adminUpdatePackage);
router.delete("/admin/rental/packages/:id", adminAuthMiddleware, RentalController.adminDeletePackage);

// Admin Rental Operational Settings
router.get("/admin/rental/settings", adminAuthMiddleware, RentalController.adminGetSettings);
router.put("/admin/rental/settings", adminAuthMiddleware, RentalController.adminUpdateSettings);

// Client / Passenger Package Discovery & Fare Estimate
router.get("/rental/packages", authMiddleware, RentalController.listActivePackagesAndConfig);
router.post("/rental/estimate", authMiddleware, RentalController.estimateFare);

module.exports = router;
