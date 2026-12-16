const express = require("express");
const router = express.Router();
const { FreightController } = require("../controllers/freight.controller");
const {
    authMiddleware,
    adminAuthMiddleware,
    requireDriver
} = require("../middleware/auth.middleware");

// Admin Freight Configuration
router.get("/admin/freight/zones", adminAuthMiddleware, FreightController.adminListZones);
router.post("/admin/freight/zones", adminAuthMiddleware, FreightController.adminCreateZone);
router.put("/admin/freight/zones/:id", adminAuthMiddleware, FreightController.adminUpdateZone);
router.delete("/admin/freight/zones/:id", adminAuthMiddleware, FreightController.adminDeleteZone);

router.get("/admin/freight/fares", adminAuthMiddleware, FreightController.adminListFares);
router.put("/admin/freight/fares/:vehicleCode", adminAuthMiddleware, FreightController.adminUpsertFare);
router.delete("/admin/freight/fares/:vehicleCode", adminAuthMiddleware, FreightController.adminDeleteFare);

router.get("/admin/freight/zone-fares", adminAuthMiddleware, FreightController.adminListZoneFares);
router.put("/admin/freight/zone-fares", adminAuthMiddleware, FreightController.adminUpsertZoneFare);
router.delete("/admin/freight/zone-fares/:id", adminAuthMiddleware, FreightController.adminDeleteZoneFare);

router.get("/admin/freight/settings", adminAuthMiddleware, FreightController.adminGetSettings);
router.put("/admin/freight/settings", adminAuthMiddleware, FreightController.adminUpdateSettings);

// Client / Passenger Freight Discovery & Quote Estimation
router.get("/freight/zones", authMiddleware, FreightController.listActiveZonesAndConfig);
router.post("/freight/estimate", authMiddleware, FreightController.estimateFare);

// Freight Delivery Exception, Retry & Return-to-Origin Lifecycle
router.post("/freight/:rideId/delivery-failed", authMiddleware, requireDriver, FreightController.markDeliveryFailed);
router.post("/freight/:rideId/retry-delivery", authMiddleware, FreightController.retryDelivery);
router.post("/freight/:rideId/return-to-origin", authMiddleware, FreightController.initiateReturnToOrigin);
router.post("/freight/:rideId/complete-return", authMiddleware, requireDriver, FreightController.completeReturnToSender);

module.exports = router;
