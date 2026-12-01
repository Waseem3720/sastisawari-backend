const express = require("express");
const router = express.Router();
const RideController = require("../controllers/ride.controller");
const RatingController = require("../controllers/rating.controller");
const { authMiddleware } = require("../middleware/auth.middleware");

// Passenger & Driver Core Booking Endpoints
router.post("/rides/request", authMiddleware, RideController.createRide);
router.get("/rides/history", authMiddleware, RideController.getUserRides);
router.get("/rides/driver/requests", authMiddleware, RideController.getNearbyRequests);
router.get("/rides/:id", authMiddleware, RideController.getRideDetails);
router.put("/rides/:id/fare", authMiddleware, RideController.updateFare);
router.post("/rides/:id/cancel", authMiddleware, RideController.cancelRide);

// Driver Trip Execution Lifecycle
router.post("/rides/:id/arrived", authMiddleware, RideController.driverArrived);
router.post("/rides/:id/start", authMiddleware, RideController.driverStart);
router.post("/rides/:id/complete", authMiddleware, RideController.driverComplete);

// Ratings & Post-Trip Feedback
router.post("/rides/:id/rate", authMiddleware, RatingController.rateRide);
router.get("/rides/:id/rating", authMiddleware, RatingController.getRating);

module.exports = router;
