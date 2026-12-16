const express = require("express");
const db = require("../config/db");
const RideModel = require("../models/ride.model");
const SupportModel = require("../models/support.model");
const identityDb = require("../config/identityDb");
const { verifyInternalServiceToken } = require("../utils/jwt");
const { isValidUuid, normalizeUuid } = require("../utils/validation");
const { success, error } = require("../utils/response");

const router = express.Router();

function requireInternalService(req, res, next) {
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : authHeader;
    if (!token) return error(res, "Internal authorization token required", 401);
    try {
        req.internalService = verifyInternalServiceToken(token);
        next();
    } catch {
        return error(res, "Invalid internal service token", 401);
    }
}

router.get("/internal/rides/:id/context", requireInternalService, async (req, res) => {
    try {
        const rideId = req.params.id;
        if (!isValidUuid(rideId)) {
            return error(res, "Valid ride ID UUID is required", 400);
        }

        const ride = await RideModel.findById(rideId);
        if (!ride) {
            return error(res, "Ride not found", 404);
        }

        let passenger = null;
        let driver = null;
        if (identityDb.pool) {
            const ids = [ride.passenger_user_id, ride.driver_user_id].filter(Boolean);
            if (ids.length) {
                const userRes = await identityDb.pool.query(
                    "SELECT id, full_name, phone_number FROM users WHERE id = ANY($1::uuid[])",
                    [ids]
                );
                for (const row of userRes.rows) {
                    if (normalizeUuid(row.id) === normalizeUuid(ride.passenger_user_id)) passenger = row;
                    if (ride.driver_user_id && normalizeUuid(row.id) === normalizeUuid(ride.driver_user_id)) driver = row;
                }
            }
        }

        return success(res, "Ride context retrieved", {
            ride: {
                id: ride.id,
                order_id: ride.order_id,
                service_type: ride.service_type,
                vehicle_type_code: ride.vehicle_type_code,
                passenger_user_id: ride.passenger_user_id,
                driver_user_id: ride.driver_user_id,
                status: ride.status,
                agreed_fare: ride.agreed_fare
            },
            passenger: passenger ? { id: passenger.id, full_name: passenger.full_name, phone_number: passenger.phone_number } : null,
            driver: driver ? { id: driver.id, full_name: driver.full_name, phone_number: driver.phone_number } : null
        });
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.get("/internal/support-tickets/:id/context", requireInternalService, async (req, res) => {
    try {
        const ticketId = req.params.id;
        if (!isValidUuid(ticketId)) {
            return error(res, "Valid support ticket ID UUID is required", 400);
        }

        const ticket = await SupportModel.getTicketById(ticketId);
        if (!ticket) {
            return error(res, "Support ticket not found", 404);
        }

        return success(res, "Support ticket context retrieved", {
            ticket: {
                id: ticket.id,
                ticket_number: ticket.ticket_number,
                user_id: ticket.user_id,
                ride_id: ticket.ride_id,
                assigned_agent_id: ticket.assigned_agent_id,
                status: ticket.status
            }
        });
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// POST /internal/rides/active-by-drivers — active ride context for Location Service online drivers map
router.post("/internal/rides/active-by-drivers", requireInternalService, async (req, res) => {
    try {
        const rawDriverIds = Array.isArray(req.body?.driver_ids) ? req.body.driver_ids : [];
        const rawRideIds = Array.isArray(req.body?.ride_ids) ? req.body.ride_ids : [];

        const driverIds = [...new Set(
            rawDriverIds.map((id) => normalizeUuid(id)).filter((id) => isValidUuid(id))
        )].slice(0, 500);
        const rideIds = [...new Set(
            rawRideIds.map((id) => normalizeUuid(id)).filter((id) => isValidUuid(id))
        )].slice(0, 500);

        if (driverIds.length === 0 && rideIds.length === 0) {
            return success(res, "Active driver rides retrieved", { by_driver_id: {}, by_ride_id: {} });
        }

        const resDb = await db.query(
            `SELECT id, order_id, service_type, status, driver_user_id, vehicle_type_code,
                    pickup_address, pickup_latitude, pickup_longitude,
                    destination_address, destination_latitude, destination_longitude,
                    started_at, created_at
             FROM rides
             WHERE status IN ('accepted', 'arrived', 'ongoing')
               AND (
                   ($1::uuid[] <> '{}'::uuid[] AND driver_user_id = ANY($1::uuid[]))
                   OR ($2::uuid[] <> '{}'::uuid[] AND id = ANY($2::uuid[]))
               )
             ORDER BY updated_at DESC, created_at DESC`,
            [driverIds, rideIds]
        );

        const byDriverId = {};
        const byRideId = {};
        for (const row of resDb.rows) {
            const mapped = {
                id: row.id,
                order_id: row.order_id,
                service_type: row.service_type,
                status: row.status,
                driver_user_id: row.driver_user_id,
                vehicle_type_code: row.vehicle_type_code,
                pickup: {
                    address: row.pickup_address || null,
                    latitude: row.pickup_latitude != null ? Number(row.pickup_latitude) : null,
                    longitude: row.pickup_longitude != null ? Number(row.pickup_longitude) : null
                },
                dropoff: {
                    address: row.destination_address || null,
                    latitude: row.destination_latitude != null ? Number(row.destination_latitude) : null,
                    longitude: row.destination_longitude != null ? Number(row.destination_longitude) : null
                },
                started_at: row.started_at || null,
                created_at: row.created_at || null
            };
            byRideId[normalizeUuid(row.id)] = mapped;
            if (row.driver_user_id) {
                const driverKey = normalizeUuid(row.driver_user_id);
                if (!byDriverId[driverKey]) {
                    byDriverId[driverKey] = mapped;
                }
            }
        }

        return success(res, "Active driver rides retrieved", {
            by_driver_id: byDriverId,
            by_ride_id: byRideId
        });
    } catch (err) {
        return error(res, err.message, 500);
    }
});

module.exports = router;
