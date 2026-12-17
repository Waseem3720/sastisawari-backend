const express = require("express");
const router = express.Router();
const UserController = require("../controllers/user.controller");
const authMiddleware = require("../middleware/auth.middleware");

// Profile, Google Linking & Emergency Contacts
router.put("/users/profile", authMiddleware, UserController.updateProfile);
router.post("/users/link-google", authMiddleware, UserController.linkGoogleAccount);
router.get("/users/emergency-contacts", authMiddleware, UserController.getEmergencyContacts);
router.post("/users/emergency-contacts", authMiddleware, UserController.addEmergencyContact);
router.delete("/users/emergency-contacts/:id", authMiddleware, UserController.deleteEmergencyContact);

module.exports = router;
