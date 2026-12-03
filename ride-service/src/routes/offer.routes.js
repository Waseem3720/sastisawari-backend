const express = require("express");
const router = express.Router();
const OfferController = require("../controllers/offer.controller");
const { authMiddleware, requirePassenger, requireDriver, requireVerifiedDriver } = require("../middleware/auth.middleware");

// inDrive Bidding & Counter-Offers
router.post("/rides/:id/offers", authMiddleware, requireVerifiedDriver, OfferController.createOffer);
router.get("/rides/:id/offers", authMiddleware, OfferController.getOffers);
router.post("/rides/:id/offers/:offerId/accept", authMiddleware, requirePassenger, OfferController.acceptOffer);
router.post("/rides/:id/offers/:offerId/decline", authMiddleware, requirePassenger, OfferController.declineOffer);
router.post("/rides/:id/offers/:offerId/withdraw", authMiddleware, requireDriver, OfferController.withdrawOffer);

module.exports = router;
