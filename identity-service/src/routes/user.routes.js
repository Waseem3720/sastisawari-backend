const express = require("express");
const router = express.Router();
const UserController = require("../controllers/user.controller");
const authMiddleware = require("../middleware/auth.middleware");

// Profile & Emergency Contacts
router.put("/users/profile", authMiddleware, UserController.updateProfile);
router.get("/users/emergency-contacts", authMiddleware, UserController.getEmergencyContacts);
router.post("/users/emergency-contacts", authMiddleware, UserController.addEmergencyContact);
router.delete("/users/emergency-contacts/:id", authMiddleware, UserController.deleteEmergencyContact);

module.exports = router;
