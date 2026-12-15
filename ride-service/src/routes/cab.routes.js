const express = require("express");
const router = express.Router();
const { CabController } = require("../controllers/cab.controller");
const { authMiddleware, adminAuthMiddleware } = require("../middleware/auth.middleware");

// Admin Cab Configuration
router.get("/admin/cab/zones", adminAuthMiddleware, CabController.adminListZones);
router.post("/admin/cab/zones", adminAuthMiddleware, CabController.adminCreateZone);
router.put("/admin/cab/zones/:id", adminAuthMiddleware, CabController.adminUpdateZone);
router.delete("/admin/cab/zones/:id", adminAuthMiddleware, CabController.adminDeleteZone);

router.get("/admin/cab/fares", adminAuthMiddleware, CabController.adminListFares);
router.put("/admin/cab/fares/:vehicleCode", adminAuthMiddleware, CabController.adminUpsertFare);
router.delete("/admin/cab/fares/:vehicleCode", adminAuthMiddleware, CabController.adminDeleteFare);

router.get("/admin/cab/zone-fares", adminAuthMiddleware, CabController.adminListZoneFares);
router.put("/admin/cab/zone-fares", adminAuthMiddleware, CabController.adminUpsertZoneFare);
router.delete("/admin/cab/zone-fares/:id", adminAuthMiddleware, CabController.adminDeleteZoneFare);

router.get("/admin/cab/settings", adminAuthMiddleware, CabController.adminGetSettings);
router.put("/admin/cab/settings", adminAuthMiddleware, CabController.adminUpdateSettings);

// Client / Passenger Cab Discovery & Fare Estimation
router.get("/cab/zones", authMiddleware, CabController.listActiveZones);
router.post("/cab/estimate", authMiddleware, CabController.estimateFare);

module.exports = router;
