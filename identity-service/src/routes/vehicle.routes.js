const express = require("express");
const router = express.Router();
const VehicleController = require("../controllers/vehicle.controller");

// Master Vehicle Catalog
router.get("/vehicles/types", VehicleController.getTypes);
router.get("/vehicles/brands", VehicleController.getBrands);
router.get("/vehicles/models", VehicleController.getModels);

module.exports = router;
