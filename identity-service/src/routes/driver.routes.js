const express = require("express");
const router = express.Router();
const DriverController = require("../controllers/driver.controller");
const authMiddleware = require("../middleware/auth.middleware");

// Driver 5-Step KYC Profiling
router.post("/driver/profile", authMiddleware, DriverController.submitProfile);
router.post("/driver/documents", authMiddleware, DriverController.uploadDocument);
router.post("/driver/vehicle", authMiddleware, DriverController.registerVehicle);
router.get("/driver/status", authMiddleware, DriverController.getStatus);
router.put("/driver/toggle-online", authMiddleware, DriverController.toggleOnline);

module.exports = router;
