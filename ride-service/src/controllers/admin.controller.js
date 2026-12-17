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
const { isValidUuid, normalizeUuid } = require("../utils/validation");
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

async function fetchRoleBookings({ roleColumn, userId, counterpartColumn, limit }) {
    const isDriver = roleColumn === "driver_user_id";
    const summaryAmountExpr = isDriver
        ? "GREATEST(0, COALESCE(rs.agreed_fare, r.agreed_fare, r.passenger_proposed_fare, 0) - COALESCE(rs.commission_charged, 0))"
        : "COALESCE(rs.agreed_fare, r.agreed_fare, r.passenger_proposed_fare, 0)";
    const summaryAlias = isDriver ? "total_earnings" : "total_spent";

    const [summaryRes, ridesRes] = await Promise.all([
        db.query(
            `SELECT
                COUNT(*)::int AS total_rides,
                COUNT(*) FILTER (WHERE r.status = 'completed')::int AS completed_rides,
                COUNT(*) FILTER (WHERE r.status::text LIKE 'cancelled%')::int AS cancelled_rides,
                COALESCE(SUM(
                    CASE
                        WHEN r.status = 'completed' THEN ${summaryAmountExpr}
                        ELSE 0
                    END
                ), 0) AS ${summaryAlias}
             FROM rides r
             LEFT JOIN ride_settlements rs ON rs.ride_id = r.id
             WHERE r.${roleColumn} = $1`,
            [userId]
        ),
        db.query(
            `SELECT r.id, r.order_id, r.service_type, r.passenger_user_id, r.driver_user_id,
                    r.vehicle_type_code, r.pickup_address, r.destination_address,
                    r.agreed_fare, r.passenger_proposed_fare, r.status,
                    r.payment_method, r.payment_status, r.created_at, r.completed_at,
                    COALESCE(rs.commission_charged, 0) AS commission_charged
             FROM rides r
             LEFT JOIN ride_settlements rs ON rs.ride_id = r.id
             WHERE r.${roleColumn} = $1
             ORDER BY r.created_at DESC
             LIMIT $2`,
            [userId, limit]
        )
    ]);

    const counterpartIds = ridesRes.rows
        .map((row) => row[counterpartColumn])
        .filter(Boolean);
    const usersById = counterpartIds.length
        ? await identityDbHelper.findUsersContactsByIds(counterpartIds)
        : {};

    const ridesByType = {
        cab: [],
        "city-to-city": [],
        parcel: [],
        freight: [],
        rental: []
    };

    for (const row of ridesRes.rows) {
        const tabKey = row.service_type === "city_to_city" ? "city-to-city" : row.service_type;
        if (!ridesByType[tabKey]) continue;

        const cKey = row[counterpartColumn] ? normalizeUuid(row[counterpartColumn]) : "";
        const counterpart = cKey ? usersById[cKey] : null;
        const counterpartName = counterpart?.full_name || counterpart?.phone_number || (isDriver ? row.pickup_address : null) || "—";

        ridesByType[tabKey].push({
            id: row.id,
            orderId: row.order_id,
            serviceType: tabKey,
            date: row.created_at,
            ...(isDriver ? { customer: counterpartName } : { driver: counterpartName }),
            pickup: row.pickup_address,
            dropoff: row.destination_address || "—",
            vehicle: row.vehicle_type_code ? titleStatus(row.vehicle_type_code) : "—",
            rideStatus: titleStatus(row.status),
            rawStatus: row.status,
            total: Number(row.agreed_fare ?? row.passenger_proposed_fare ?? 0),
            commissionCharged: Number(row.commission_charged || 0),
            paymentMethod: row.payment_method || "cash",
            paymentStatus: row.payment_status || (row.status === "completed" ? "paid" : "pending")
        });
    }

    const s = summaryRes.rows[0] || {};
    return {
        summary: {
            total_rides: Number(s.total_rides || 0),
            completed_rides: Number(s.completed_rides || 0),
            cancelled_rides: Number(s.cancelled_rides || 0),
            [summaryAlias]: Number(s[summaryAlias] || 0)
        },
        rides_by_type: ridesByType
    };
}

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

    // GET /api/v1/admin/bookings/driver/:driverUserId
    async listDriverBookings(req, res) {
        try {
            const driverUserId = normalizeUuid(req.params.driverUserId);
            if (!isValidUuid(driverUserId)) {
                return error(res, "Valid driver_user_id UUID is required", 400);
            }

            const rawLimit = parseInt(req.query?.limit, 10);
            const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 100;
            const data = await fetchRoleBookings({
                roleColumn: "driver_user_id",
                userId: driverUserId,
                counterpartColumn: "passenger_user_id",
                limit
            });
            return success(res, "Driver bookings retrieved", data);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/admin/bookings/customer/:customerUserId
    async listCustomerBookings(req, res) {
        try {
            const customerUserId = normalizeUuid(req.params.customerUserId);
            if (!isValidUuid(customerUserId)) {
                return error(res, "Valid customer_user_id UUID is required", 400);
            }

            const rawLimit = parseInt(req.query?.limit, 10);
            const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 100;
            const data = await fetchRoleBookings({
                roleColumn: "passenger_user_id",
                userId: customerUserId,
                counterpartColumn: "driver_user_id",
                limit
            });
            return success(res, "Customer bookings retrieved", data);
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
