const express = require("express");
const router = express.Router();
const LocationController = require("../controllers/location.controller");
const { authMiddleware } = require("../middleware/auth.middleware");

// Driver GPS Telematics Ping, Nearby Discovery, Geocoding & Directions
router.post("/location/ping", authMiddleware, LocationController.pingLocation);
router.get("/location/nearby-drivers", authMiddleware, LocationController.getNearbyDrivers);
router.get("/location/rides/:rideId/driver", authMiddleware, LocationController.getRideDriverLocation);
router.get("/location/breadcrumbs/:rideId", authMiddleware, LocationController.getBreadcrumbs);
router.get("/location/geocode", authMiddleware, LocationController.geocode);
router.get("/location/directions", authMiddleware, LocationController.directions);

module.exports = router;
