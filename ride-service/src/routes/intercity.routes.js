const express = require("express");
const router = express.Router();
const { IntercityController } = require("../controllers/intercity.controller");
const { authMiddleware, adminAuthMiddleware } = require("../middleware/auth.middleware");

// Admin Intercity Configuration
router.get("/admin/intercity/cities", adminAuthMiddleware, IntercityController.adminListCities);
router.post("/admin/intercity/cities", adminAuthMiddleware, IntercityController.adminCreateCity);
router.put("/admin/intercity/cities/:id", adminAuthMiddleware, IntercityController.adminUpdateCity);
router.delete("/admin/intercity/cities/:id", adminAuthMiddleware, IntercityController.adminDeleteCity);

router.get("/admin/intercity/corridors", adminAuthMiddleware, IntercityController.adminListCorridors);
router.post("/admin/intercity/corridors", adminAuthMiddleware, IntercityController.adminCreateCorridor);
router.put("/admin/intercity/corridors/:id", adminAuthMiddleware, IntercityController.adminUpdateCorridor);
router.delete("/admin/intercity/corridors/:id", adminAuthMiddleware, IntercityController.adminDeleteCorridor);

router.get("/admin/intercity/settings", adminAuthMiddleware, IntercityController.adminGetSettings);
router.put("/admin/intercity/settings", adminAuthMiddleware, IntercityController.adminUpdateSettings);

// Client / Passenger Intercity Discovery & Estimation
router.get("/intercity/cities", authMiddleware, IntercityController.listActiveCities);
router.post("/intercity/estimate", authMiddleware, IntercityController.estimateFare);
router.get("/intercity/shared/availability", authMiddleware, IntercityController.getSharedAvailability);

module.exports = router;
