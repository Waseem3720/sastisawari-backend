const express = require("express");
const router = express.Router();
const WalletController = require("../controllers/wallet.controller");
const { authMiddleware } = require("../middleware/auth.middleware");

// Digital In-App Wallets & Top-up
router.get("/wallet/balance", authMiddleware, WalletController.getBalance);
router.get("/wallet/transactions", authMiddleware, WalletController.getTransactions);
router.post("/wallet/topup", authMiddleware, WalletController.topupWallet);

module.exports = router;
