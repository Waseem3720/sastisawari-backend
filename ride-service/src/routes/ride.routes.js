const express = require("express");
const router = express.Router();
const RideController = require("../controllers/ride.controller");
const RatingController = require("../controllers/rating.controller");
const {
    authMiddleware,
    requirePassenger,
    requireDriver,
    requireVerifiedDriver
} = require("../middleware/auth.middleware");

// Passenger & Driver Core Booking Endpoints
router.post("/rides/request", authMiddleware, requirePassenger, RideController.createRide);
router.get("/rides/history", authMiddleware, RideController.getUserRides);
router.get("/rides/driver/requests", authMiddleware, requireVerifiedDriver, RideController.getNearbyRequests);
router.get("/rides/:id", authMiddleware, RideController.getRideDetails);
router.put("/rides/:id/fare", authMiddleware, requirePassenger, RideController.updateFare);
router.post("/rides/:id/cancel", authMiddleware, RideController.cancelRide);

// Driver Trip Execution Lifecycle
router.post("/rides/:id/arrived", authMiddleware, requireDriver, RideController.driverArrived);
router.post("/rides/:id/start", authMiddleware, requireDriver, RideController.driverStart);
router.post("/rides/:id/complete", authMiddleware, requireDriver, RideController.driverComplete);

// Ratings & Post-Trip Feedback
router.post("/rides/:id/rate", authMiddleware, RatingController.rateRide);
router.get("/rides/:id/rating", authMiddleware, RatingController.getRating);

module.exports = router;
