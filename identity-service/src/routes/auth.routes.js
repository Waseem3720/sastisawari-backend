const express = require("express");
const router = express.Router();
const AuthController = require("../controllers/auth.controller");
const authMiddleware = require("../middleware/auth.middleware");

// Public Auth Endpoints
router.get("/auth/config", AuthController.getAuthConfig);
router.post("/auth/request-otp", AuthController.requestOTP);
router.post("/auth/verify-otp", AuthController.verifyOTP);
router.post("/auth/google", AuthController.googleLogin);

// Protected User State Endpoints
router.get("/users/me", authMiddleware, AuthController.getMe);
router.post("/users/switch-role", authMiddleware, AuthController.switchRole);
router.post("/auth/logout", authMiddleware, AuthController.logout);

module.exports = router;
