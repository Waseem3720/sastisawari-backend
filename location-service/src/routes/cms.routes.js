const express = require("express");
const router = express.Router();
const CMSController = require("../controllers/cms.controller");

// Mobile CMS: Onboarding carousel & Promotional banners
router.get("/content/onboarding", CMSController.getOnboarding);
router.get("/content/banners", CMSController.getBanners);

module.exports = router;
