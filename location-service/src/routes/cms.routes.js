const express = require("express");
const router = express.Router();
const CMSController = require("../controllers/cms.controller");

// Mobile CMS & Public Map Config (Onboarding carousel, Promotional banners, Client Map SDK config)
router.get("/content/onboarding", CMSController.getOnboarding);
router.get("/content/banners", CMSController.getBanners);
router.get("/content/map-config", CMSController.getMapConfig);

module.exports = router;
