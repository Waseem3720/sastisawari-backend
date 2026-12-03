const express = require("express");
const router = express.Router();
const WalletController = require("../controllers/wallet.controller");
const { authMiddleware } = require("../middleware/auth.middleware");

// Digital In-App Wallets & Top-up
router.get("/wallet/balance", authMiddleware, WalletController.getBalance);
router.get("/wallet/transactions", authMiddleware, WalletController.getTransactions);
router.post("/wallet/topup", authMiddleware, WalletController.topupWallet);
router.post("/wallet/topup/initiate", authMiddleware, WalletController.initiateTopup);
router.get("/wallet/topup/:txnRef/status", authMiddleware, WalletController.inquireTopupStatus);
router.post("/wallet/topup/callback/:gateway", WalletController.handleGatewayCallback);

module.exports = router;
