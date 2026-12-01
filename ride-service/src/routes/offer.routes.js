const express = require("express");
const router = express.Router();
const OfferController = require("../controllers/offer.controller");
const { authMiddleware } = require("../middleware/auth.middleware");

// inDrive Bidding & Counter-Offers
router.post("/rides/:id/offers", authMiddleware, OfferController.createOffer);
router.get("/rides/:id/offers", authMiddleware, OfferController.getOffers);
router.post("/rides/:id/offers/:offerId/accept", authMiddleware, OfferController.acceptOffer);
router.post("/rides/:id/offers/:offerId/decline", authMiddleware, OfferController.declineOffer);
router.post("/rides/:id/offers/:offerId/withdraw", authMiddleware, OfferController.withdrawOffer);

module.exports = router;
