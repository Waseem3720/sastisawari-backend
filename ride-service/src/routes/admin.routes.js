const express = require("express");
const router = express.Router();
const AdminRideController = require("../controllers/admin.controller");
const { adminAuthMiddleware } = require("../middleware/auth.middleware");

// Admin Booking Dispatches & History
router.get("/admin/bookings", adminAuthMiddleware, AdminRideController.listBookings);
router.get("/admin/bookings/detail/:orderId", adminAuthMiddleware, AdminRideController.getBookingDetail);
router.get("/admin/bookings/driver/:driverUserId", adminAuthMiddleware, AdminRideController.listDriverBookings);
router.get("/admin/bookings/customer/:customerUserId", adminAuthMiddleware, AdminRideController.listCustomerBookings);
router.post("/admin/bookings/:id/override-status", adminAuthMiddleware, AdminRideController.overrideStatus);

// Master Catalogs & Zones
router.get("/admin/zones", adminAuthMiddleware, AdminRideController.getZones);

// Support Desk & Dispute Tickets
router.get("/admin/support/tickets", adminAuthMiddleware, AdminRideController.listAllTickets);
router.put("/admin/support/tickets/:id/status", adminAuthMiddleware, AdminRideController.updateTicketStatus);

// Ride Completion Financial Settlements & Manual Recovery
router.get("/admin/settlements", adminAuthMiddleware, AdminRideController.listSettlements);
router.post("/admin/settlements/:rideId/retry", adminAuthMiddleware, AdminRideController.retrySettlement);

module.exports = router;
