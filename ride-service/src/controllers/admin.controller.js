const { Pool } = require("pg");
const RideModel = require("../models/ride.model");
const VerticalModel = require("../models/vertical.model");
const ZoneModel = require("../models/zone.model");
const SupportModel = require("../models/support.model");
const db = require("../config/db");
const { success, error } = require("../utils/response");

// Passenger details identity DB se (booking detail enrichment ke liye, read-only).
if (!process.env.IDENTITY_DATABASE_URL) {
    throw new Error("IDENTITY_DATABASE_URL must be configured in environment variables");
}

const identityDb = new Pool({
    connectionString: process.env.IDENTITY_DATABASE_URL,
    ...(process.env.IDENTITY_DATABASE_URL.includes("sslmode=require") && { ssl: { rejectUnauthorized: false } }),
    max: 5,
    connectionTimeoutMillis: 2000
});

identityDb.on("error", (err) => {
    console.error("Unexpected error on idle identityDb client", err);
});

const titleStatus = (value) => String(value || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
const enumStatus = (value) => String(value || "").trim().toLowerCase().replace(/\s+/g, "_");

const AdminRideController = {
    // GET /api/v1/admin/bookings
    async listBookings(req, res) {
        try {
            const { service_type, status, limit, offset } = req.query;
            const rides = await RideModel.listAllRidesAdmin({
                service_type,
                status,
                limit: parseInt(limit, 10) || 20,
                offset: parseInt(offset, 10) || 0
            });

            return success(res, "Bookings retrieved", rides);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/admin/bookings/detail/:orderId
    async getBookingDetail(req, res) {
        try {
            const orderId = req.params.orderId;
            const ride = await RideModel.findByOrderId(orderId);

            if (!ride) return error(res, "Order not found", 404);

            const [stopsResult, ratingResult] = await Promise.all([
                db.query("SELECT * FROM ride_stops WHERE ride_id = $1 ORDER BY stop_order ASC", [ride.id]),
                db.query("SELECT * FROM trip_ratings WHERE ride_id = $1 LIMIT 1", [ride.id])
            ]);

            const verticalTables = {
                rental: "rental_booking_details",
                parcel: "parcel_booking_details",
                freight: "freight_booking_details",
                city_to_city: "city_to_city_details"
            };
            let vertical = null;
            const verticalTable = verticalTables[ride.service_type];
            if (verticalTable) {
                try {
                    const verticalResult = await db.query(`SELECT * FROM ${verticalTable} WHERE ride_id = $1`, [ride.id]);
                    vertical = verticalResult.rows[0] || null;
                } catch (err) {
                    vertical = null;
                }
            }

            let passenger = null;
            try {
                const passengerResult = await identityDb.query(
                    "SELECT id, full_name, email, phone_number, avatar_url FROM users WHERE id = $1",
                    [ride.passenger_user_id]
                );
                passenger = passengerResult.rows[0] || null;
            } catch (err) {
                passenger = null;
            }

            return success(res, "Order details retrieved", {
                ...ride,
                vertical,
                passenger,
                stops: stopsResult.rows,
                rating: ratingResult.rows[0] || null
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/admin/bookings/:id/override-status
    async overrideStatus(req, res) {
        try {
            const rideId = req.params.id;
            const { status, reason } = req.body;

            const updated = await RideModel.cancelRide(rideId, {
                reason: reason || "Manual admin override",
                cancelled_by: "admin"
            });

            return success(res, "Ride status overridden", updated);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/admin/rental-packages
    async getRentalPackages(req, res) {
        try {
            const packages = await VerticalModel.getRentalPackages();
            return success(res, "Rental packages retrieved", packages);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/admin/zones
    async getZones(req, res) {
        try {
            const zones = await ZoneModel.getZones();
            const surge = await ZoneModel.getSurgeRule();
            return success(res, "Operational zones retrieved", { zones, surge_rules: surge });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // Support Tickets Admin Desk
    async listAllTickets(req, res) {
        try {
            const { status, category, limit, offset } = req.query;
            const tickets = await SupportModel.getAllTicketsAdmin({
                status: status ? enumStatus(status) : status,
                category,
                limit: parseInt(limit, 10) || 20,
                offset: parseInt(offset, 10) || 0
            });
            return success(res, "Support tickets retrieved", tickets.map((ticket) => ({ ...ticket, status: titleStatus(ticket.status) })));
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    async updateTicketStatus(req, res) {
        try {
            const ticketId = req.params.id;
            const { status } = req.body;

            const updated = await SupportModel.updateTicketStatus(ticketId, enumStatus(status), req.admin ? req.admin.id : null);
            return success(res, `Ticket status updated to ${status}`, updated ? { ...updated, status: titleStatus(updated.status) } : updated);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = AdminRideController;
