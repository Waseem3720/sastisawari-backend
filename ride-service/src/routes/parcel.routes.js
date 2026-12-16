const express = require("express");
const router = express.Router();
const { ParcelController } = require("../controllers/parcel.controller");
const {
    authMiddleware,
    adminAuthMiddleware,
    requireDriver
} = require("../middleware/auth.middleware");

// Admin Parcel Configuration
router.get("/admin/parcel/zones", adminAuthMiddleware, ParcelController.adminListZones);
router.post("/admin/parcel/zones", adminAuthMiddleware, ParcelController.adminCreateZone);
router.put("/admin/parcel/zones/:id", adminAuthMiddleware, ParcelController.adminUpdateZone);
router.delete("/admin/parcel/zones/:id", adminAuthMiddleware, ParcelController.adminDeleteZone);

router.get("/admin/parcel/fares", adminAuthMiddleware, ParcelController.adminListFares);
router.put("/admin/parcel/fares/:vehicleCode", adminAuthMiddleware, ParcelController.adminUpsertFare);
router.delete("/admin/parcel/fares/:vehicleCode", adminAuthMiddleware, ParcelController.adminDeleteFare);

router.get("/admin/parcel/zone-fares", adminAuthMiddleware, ParcelController.adminListZoneFares);
router.put("/admin/parcel/zone-fares", adminAuthMiddleware, ParcelController.adminUpsertZoneFare);
router.delete("/admin/parcel/zone-fares/:id", adminAuthMiddleware, ParcelController.adminDeleteZoneFare);

router.get("/admin/parcel/settings", adminAuthMiddleware, ParcelController.adminGetSettings);
router.put("/admin/parcel/settings", adminAuthMiddleware, ParcelController.adminUpdateSettings);

// Client / Passenger Parcel Discovery & Fare Estimation
router.get("/parcel/zones", authMiddleware, ParcelController.listActiveZonesAndConfig);
router.post("/parcel/estimate", authMiddleware, ParcelController.estimateFare);

// Parcel Delivery Exception, Retry & Return-to-Sender Lifecycle
router.post("/parcel/:rideId/delivery-failed", authMiddleware, requireDriver, ParcelController.markDeliveryFailed);
router.post("/parcel/:rideId/retry-delivery", authMiddleware, ParcelController.retryDelivery);
router.post("/parcel/:rideId/return-to-sender", authMiddleware, ParcelController.initiateReturnToSender);
router.post("/parcel/:rideId/complete-return", authMiddleware, requireDriver, ParcelController.completeReturnToSender);

module.exports = router;
