const { Pool } = require("pg");
const RideModel = require("../models/ride.model");
const VerticalModel = require("../models/vertical.model");
const CabModel = require("../models/cab.model");
const ParcelModel = require("../models/parcel.model");
const RentalModel = require("../models/rental.model");
const FreightModel = require("../models/freight.model");
const ZoneModel = require("../models/zone.model");
const SupportModel = require("../models/support.model");
const SettlementModel = require("../models/settlement.model");
const SettlementService = require("../services/settlement.service");
const identityDbHelper = require("../config/identityDb");
const { normalizeUuid } = require("../utils/validation");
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
                cab: "cab_booking_details",
                rental: "rental_booking_details",
                parcel: "parcel_booking_details",
                freight: "freight_booking_details",
                city_to_city: "city_to_city_details"
            };
            let vertical = null;
            const verticalTable = verticalTables[ride.service_type];
            if (verticalTable) {
                try {
                    if (ride.service_type === "cab") {
                        vertical = await CabModel.getCabBookingDetails(ride.id);
                    } else if (ride.service_type === "city_to_city") {
                        vertical = await VerticalModel.getCityToCityDetails(ride.id);
                    } else if (ride.service_type === "parcel") {
                        vertical = await ParcelModel.getParcelDetails(ride.id);
                    } else if (ride.service_type === "rental") {
                        vertical = await RentalModel.getRentalDetails(ride.id);
                    } else if (ride.service_type === "freight") {
                        vertical = await FreightModel.getFreightDetails(ride.id);
                    } else {
                        const verticalResult = await db.query(`SELECT * FROM ${verticalTable} WHERE ride_id = $1`, [ride.id]);
                        vertical = verticalResult.rows[0] || null;
                    }
                } catch (err) {
                    vertical = null;
                }
            }

            let vehicleCapacity = null;
            if (ride.vehicle_type_code) {
                try {
                    const vtInfo = await identityDbHelper.findVehicleTypeByCode(ride.vehicle_type_code);
                    vehicleCapacity = vtInfo?.seating_capacity ?? null;
                } catch {
                    vehicleCapacity = null;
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

            let driverSummary = null;
            if (ride.driver_user_id) {
                try {
                    driverSummary = await identityDbHelper.getDriverSummary(ride.driver_user_id);
                } catch {
                    driverSummary = null;
                }
            }

            let settlement = null;
            try {
                settlement = await SettlementModel.getByRideId(ride.id);
            } catch {
                settlement = null;
            }
            const derivedPaymentStatus = settlement
                ? (settlement.status === "succeeded" ? "paid" : settlement.status)
                : ride.payment_status;

            return success(res, "Order details retrieved", {
                ...ride,
                ...(derivedPaymentStatus ? { payment_status: derivedPaymentStatus } : {}),
                settlement,
                vertical,
                ...(ride.service_type === "parcel" ? { parcel_details: vertical } : {}),
                ...(ride.service_type === "rental" ? { rental_details: vertical } : {}),
                ...(ride.service_type === "freight" ? { freight_details: vertical } : {}),
                vehicle_capacity: vehicleCapacity,
                passenger,
                driver: driverSummary ? driverSummary.driver : null,
                vehicle: driverSummary ? driverSummary.vehicle : null,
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
    },

    // GET /api/v1/admin/settlements
    async listSettlements(req, res) {
        try {
            const { status, limit, offset } = req.query || {};
            const { rows, summary } = await SettlementModel.listAdmin({
                status: status || null,
                limit: parseInt(limit, 10) || 100,
                offset: parseInt(offset, 10) || 0
            });

            const userIds = [];
            for (const row of rows) {
                if (row.driver_user_id) userIds.push(row.driver_user_id);
                if (row.passenger_user_id) userIds.push(row.passenger_user_id);
            }
            const usersById = await identityDbHelper.findUsersContactsByIds(userIds);

            const settlements = rows.map((row) => {
                const dKey = row.driver_user_id ? normalizeUuid(row.driver_user_id) : "";
                const pKey = row.passenger_user_id ? normalizeUuid(row.passenger_user_id) : "";
                const driver = dKey ? usersById[dKey] : null;
                const passenger = pKey ? usersById[pKey] : null;
                return {
                    ...row,
                    agreed_fare: Number(row.agreed_fare || 0),
                    commission_charged: Number(row.commission_charged || 0),
                    driver_name: driver?.full_name || null,
                    driver_phone: driver?.phone_number || null,
                    passenger_name: passenger?.full_name || null,
                    passenger_phone: passenger?.phone_number || null
                };
            });

            return success(res, "Ride settlements retrieved", {
                settlements,
                summary
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/admin/settlements/:rideId/retry
    async retrySettlement(req, res) {
        try {
            const result = await SettlementService.retrySettlementByAdmin(req.params.rideId);
            if (result.alreadySettled) {
                return success(res, "Settlement already completed for this ride", result.settlement);
            }
            if (result.failed) {
                return res.status(422).json({
                    success: false,
                    message: result.error?.message || "Settlement retry failed",
                    data: result.settlement
                });
            }
            return success(res, "Ride settlement retried and succeeded", result.settlement);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    }
};

module.exports = AdminRideController;
