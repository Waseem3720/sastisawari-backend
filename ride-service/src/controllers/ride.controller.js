const RideModel = require("../models/ride.model");
const StopModel = require("../models/stop.model");
const VerticalModel = require("../models/vertical.model");
const identityDb = require("../config/identityDb");
const paymentDb = require("../config/paymentDb");
const { requireRideSettings } = require("../utils/rideSettings");
const { notifyRideLifecycle, fetchDriverLocation } = require("../utils/notificationBridge");
const { isValidUuid, normalizeUuid } = require("../utils/validation");

function haversineKm(lat1, lng1, lat2, lng2) {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const R = 6371;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2
        + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
const { generateOrderId, generateRideOTP, generateParcelPIN } = require("../utils/orderId");
const { success, error } = require("../utils/response");

function sanitizeRideForViewer(ride, viewerUserId) {
    if (!ride) return ride;
    const isPassenger = normalizeUuid(ride.passenger_user_id) === normalizeUuid(viewerUserId);
    if (isPassenger) return ride;
    const { ride_start_otp, ...safeRide } = ride;
    return safeRide;
}

function computeCancellationFee(ride, financialSettings) {
    if (!financialSettings || !financialSettings.cancellation_charge_status) {
        return 0;
    }
    const rawValue = Number(financialSettings.cancellation_charge_value);
    if (!Number.isFinite(rawValue) || rawValue <= 0) {
        return 0;
    }
    if (financialSettings.cancellation_charge_type === "percentage") {
        const baseFare = Number(ride.agreed_fare || ride.passenger_proposed_fare || 0);
        return Number(((baseFare * rawValue) / 100).toFixed(2));
    }
    return Number(rawValue.toFixed(2));
}

const RideController = {
    // POST /api/v1/rides/request (Creates request across all 5 verticals)
    async createRide(req, res) {
        try {
            const {
                service_type,
                vehicle_type_code,
                pickup_address,
                pickup_latitude,
                pickup_longitude,
                destination_address,
                destination_latitude,
                destination_longitude,
                estimated_distance_km,
                estimated_duration_mins,
                passenger_proposed_fare,
                auto_accept_enabled = false,
                stops = [],
                vertical_data = {}
            } = req.body;

            const validServices = ["cab", "city_to_city", "rental", "parcel", "freight"];
            if (!service_type || !validServices.includes(service_type)) {
                return error(res, `Invalid service_type. Must be one of: ${validServices.join(", ")}`, 400);
            }

            if (!pickup_address || pickup_latitude == null || pickup_longitude == null) {
                return error(res, "Pickup address and GPS coordinates are required", 400);
            }

            if (!passenger_proposed_fare || Number(passenger_proposed_fare) <= 0) {
                return error(res, "Valid passenger proposed fare is required", 400);
            }

            if (!vehicle_type_code || !String(vehicle_type_code).trim()) {
                return error(res, "vehicle_type_code is required", 400);
            }

            const { searchTimerSeconds, minAcceptAmount } = await requireRideSettings();
            if (minAcceptAmount > 0 && Number(passenger_proposed_fare) < minAcceptAmount) {
                return error(res, `Minimum ride amount is Rs ${minAcceptAmount}`, 400);
            }

            const order_id = generateOrderId();
            const start_otp = service_type === "parcel" ? generateParcelPIN() : generateRideOTP();

            // 1. Create Core Ride
            const ride = await RideModel.createRide({
                order_id,
                service_type,
                passenger_user_id: req.user.id,
                vehicle_type_code: String(vehicle_type_code).trim(),
                pickup_address,
                pickup_latitude,
                pickup_longitude,
                destination_address,
                destination_latitude,
                destination_longitude,
                estimated_distance_km: estimated_distance_km != null ? Number(estimated_distance_km) : null,
                estimated_duration_mins: estimated_duration_mins != null ? parseInt(estimated_duration_mins, 10) : null,
                passenger_proposed_fare: Number(passenger_proposed_fare),
                ride_start_otp: start_otp,
                auto_accept_enabled: Boolean(auto_accept_enabled)
            });

            // 2. Insert Stops (if any)
            let insertedStops = [];
            if (stops && stops.length > 0) {
                insertedStops = await StopModel.addStops(ride.id, stops);
            }

            // 3. Attach Vertical Specific Details
            let verticalSpecifics = null;
            if (service_type === "city_to_city") {
                verticalSpecifics = await VerticalModel.saveCityToCityDetails(ride.id, vertical_data);
            } else if (service_type === "rental") {
                verticalSpecifics = await VerticalModel.saveRentalBookingDetails(ride.id, vertical_data);
            } else if (service_type === "parcel") {
                verticalSpecifics = await VerticalModel.saveParcelDetails(ride.id, {
                    ...vertical_data,
                    confirmation_pin: start_otp
                });
            } else if (service_type === "freight") {
                verticalSpecifics = await VerticalModel.saveFreightDetails(ride.id, vertical_data);
            }

            return success(res, "Ride requested successfully. Searching for nearby captains...", {
                ride,
                stops: insertedStops,
                vertical_details: verticalSpecifics,
                search_timer_seconds: searchTimerSeconds
            }, 201);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // GET /api/v1/rides/:id
    async getRideDetails(req, res) {
        try {
            const rideId = normalizeUuid(req.params.id);
            if (!isValidUuid(rideId)) {
                return error(res, "Valid ride ID UUID is required", 400);
            }

            const ride = await RideModel.findById(rideId);
            if (!ride) return error(res, "Ride not found", 404);

            const userId = normalizeUuid(req.user.id);
            const isPassenger = normalizeUuid(ride.passenger_user_id) === userId;
            const isAssignedDriver = Boolean(ride.driver_user_id) && normalizeUuid(ride.driver_user_id) === userId;
            let isEligibleOpenViewer = false;
            if (!isPassenger && !isAssignedDriver && req.user.primary_role === "driver" && ride.status === "placed") {
                const eligibility = await identityDb.findDriverEligibility(userId);
                isEligibleOpenViewer = Boolean(
                    eligibility && eligibility.status === "active"
                    && eligibility.is_driver_verified && eligibility.approval_status === "approved"
                );
            }

            if (!isPassenger && !isAssignedDriver && !isEligibleOpenViewer) {
                return error(res, "You are not authorized to view this ride", 403);
            }

            const stops = await StopModel.getStops(rideId);

            let verticalDetails = null;
            if (ride.service_type === "city_to_city") {
                verticalDetails = await VerticalModel.getCityToCityDetails(rideId);
            } else if (ride.service_type === "rental") {
                verticalDetails = await VerticalModel.getRentalBookingDetails(rideId);
            } else if (ride.service_type === "parcel") {
                verticalDetails = await VerticalModel.getParcelDetails(rideId);
            } else if (ride.service_type === "freight") {
                verticalDetails = await VerticalModel.getFreightDetails(rideId);
            }

            const driverSummary = ride.driver_user_id
                ? await identityDb.getDriverSummary(ride.driver_user_id)
                : null;

            return success(res, "Ride details retrieved", {
                ride: sanitizeRideForViewer(ride, userId),
                stops,
                vertical_details: verticalDetails,
                driver: driverSummary ? driverSummary.driver : null,
                vehicle: driverSummary ? driverSummary.vehicle : null
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // PUT /api/v1/rides/:id/fare (Edit fare during finding drivers screen - FIND-3)
    async updateFare(req, res) {
        try {
            const rideId = normalizeUuid(req.params.id);
            if (!isValidUuid(rideId)) {
                return error(res, "Valid ride ID UUID is required", 400);
            }

            const { new_fare } = req.body;
            if (!new_fare || !Number.isFinite(Number(new_fare)) || Number(new_fare) <= 0) {
                return error(res, "Valid new fare is required", 400);
            }

            const { minAcceptAmount } = await requireRideSettings();
            if (minAcceptAmount > 0 && Number(new_fare) < minAcceptAmount) {
                return error(res, `Minimum ride amount is Rs ${minAcceptAmount}`, 400);
            }

            const ride = await RideModel.findById(rideId);
            if (!ride) {
                return error(res, "Ride not found", 404);
            }

            const passengerUserId = normalizeUuid(req.user.id);
            if (normalizeUuid(ride.passenger_user_id) !== passengerUserId) {
                return error(res, "Only the ride passenger can update the proposed fare", 403);
            }
            if (ride.status !== "placed") {
                return error(res, "Ride is no longer in 'placed' status", 400);
            }

            const updated = await RideModel.updateProposedFare(rideId, Number(new_fare));
            if (!updated) {
                return error(res, "Ride is no longer in 'placed' status", 400);
            }

            notifyRideLifecycle({
                eventType: "ride_fare_updated",
                rideId,
                passengerUserId,
                driverUserId: null,
                payload: { ride: sanitizeRideForViewer(updated, null) }
            });

            return success(res, "Proposed fare updated successfully", updated);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/rides/:id/cancel
    async cancelRide(req, res) {
        try {
            const rideId = normalizeUuid(req.params.id);
            if (!isValidUuid(rideId)) {
                return error(res, "Valid ride ID UUID is required", 400);
            }

            const ride = await RideModel.findById(rideId);
            if (!ride) {
                return error(res, "Ride not found", 404);
            }

            const userId = normalizeUuid(req.user.id);
            const isPassenger = normalizeUuid(ride.passenger_user_id) === userId;
            const isAssignedDriver = Boolean(ride.driver_user_id) && normalizeUuid(ride.driver_user_id) === userId;
            if (!isPassenger && !isAssignedDriver) {
                return error(res, "Only the ride passenger or assigned driver can cancel this ride", 403);
            }

            const { reason } = req.body || {};
            const cancelled_by = isAssignedDriver ? "driver" : "passenger";
            const cancelledResult = await RideModel.cancelRideWithCleanup(rideId, {
                reason: (reason && String(reason).trim()) || "Cancelled by user",
                cancelled_by
            });

            if (!cancelledResult) {
                return error(res, "Ride cannot be cancelled at this stage", 400);
            }

            let cancellationFee = 0;
            let cancellationFeeCharged = false;
            if (["accepted", "arrived"].includes(cancelledResult.previous_status) && paymentDb.pool) {
                try {
                    const financialSettings = await paymentDb.getFinancialSettings();
                    cancellationFee = computeCancellationFee(ride, financialSettings);
                    if (cancellationFee > 0) {
                        const penalty = await paymentDb.applyCancellationPenalty({
                            userId,
                            rideId,
                            userType: cancelled_by,
                            amount: cancellationFee
                        });
                        cancellationFeeCharged = Boolean(penalty.charged);
                    }
                } catch (feeErr) {
                    console.warn(`Cancellation penalty skipped for ride ${rideId}:`, feeErr.message);
                }
            }

            notifyRideLifecycle({
                eventType: "ride_cancelled",
                rideId,
                passengerUserId: ride.passenger_user_id,
                driverUserId: ride.driver_user_id,
                payload: {
                    ride: sanitizeRideForViewer(cancelledResult.ride, null),
                    cancelled_by,
                    cancellation_fee: cancellationFee,
                    cancellation_fee_charged: cancellationFeeCharged
                }
            });

            return success(res, "Ride cancelled successfully", {
                ...sanitizeRideForViewer(cancelledResult.ride, userId),
                cancellation_fee: cancellationFee,
                cancellation_fee_charged: cancellationFeeCharged
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/rides/driver/requests (Incoming ride dispatches for online drivers)
    async getNearbyRequests(req, res) {
        try {
            const { searchTimerSeconds, driverSearchRadiusKm } = await requireRideSettings();
            const driverId = normalizeUuid(req.user.id);

            const subCheck = await paymentDb.checkDriverSubscriptionEligibility(driverId);
            if (subCheck.required && !subCheck.eligible) {
                return error(res, "Active driver subscription plan is required to access ride requests", 403);
            }

            const { vehicle_type_code, service_type, latitude, longitude } = req.query;
            let requests = await RideModel.listActiveRequestsForDriver({
                vehicle_type_code,
                service_type,
                searchTimerSeconds
            });

            if (driverSearchRadiusKm > 0) {
                let driverLat = latitude != null ? Number(latitude) : null;
                let driverLng = longitude != null ? Number(longitude) : null;
                if (!Number.isFinite(driverLat) || !Number.isFinite(driverLng)) {
                    const loc = await fetchDriverLocation(driverId);
                    if (loc) {
                        driverLat = Number(loc.latitude);
                        driverLng = Number(loc.longitude);
                    }
                }
                if (Number.isFinite(driverLat) && Number.isFinite(driverLng)) {
                    requests = requests.filter((rideItem) => {
                        const pLat = Number(rideItem.pickup_latitude);
                        const pLng = Number(rideItem.pickup_longitude);
                        if (!Number.isFinite(pLat) || !Number.isFinite(pLng)) return false;
                        return haversineKm(driverLat, driverLng, pLat, pLng) <= driverSearchRadiusKm;
                    });
                }
            }

            return success(res, "Active incoming requests retrieved", requests);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // POST /api/v1/rides/:id/arrived (Captain arrived at pickup - DARR-1)
    async driverArrived(req, res) {
        try {
            const rideId = normalizeUuid(req.params.id);
            if (!isValidUuid(rideId)) {
                return error(res, "Valid ride ID UUID is required", 400);
            }

            const driverUserId = normalizeUuid(req.user.id);
            const arrived = await RideModel.markArrived(rideId, driverUserId);
            if (!arrived) {
                return error(res, "Cannot mark arrival. Check ride status or driver assignment.", 400);
            }

            const safeRide = sanitizeRideForViewer(arrived, driverUserId);
            notifyRideLifecycle({
                eventType: "ride_arrived",
                rideId,
                passengerUserId: arrived.passenger_user_id,
                driverUserId,
                payload: { ride: safeRide }
            });

            return success(res, "Captain has arrived at pickup location. Waiting for passenger...", safeRide);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/rides/:id/start (Captain starts trip with OTP/PIN - DARR-3)
    async driverStart(req, res) {
        try {
            const rideId = normalizeUuid(req.params.id);
            if (!isValidUuid(rideId)) {
                return error(res, "Valid ride ID UUID is required", 400);
            }

            const { otp } = req.body;
            if (!otp || !String(otp).trim()) {
                return error(res, "Ride OTP or Parcel PIN is required to start trip", 400);
            }

            const driverUserId = normalizeUuid(req.user.id);
            const started = await RideModel.startRide(rideId, driverUserId, String(otp).trim());
            const safeRide = sanitizeRideForViewer(started, driverUserId);

            notifyRideLifecycle({
                eventType: "ride_started",
                rideId,
                passengerUserId: started.passenger_user_id,
                driverUserId,
                payload: { ride: safeRide }
            });

            return success(res, "Trip started successfully. Navigation in progress.", safeRide);
        } catch (err) {
            return error(res, err.message, 400);
        }
    },

    // POST /api/v1/rides/:id/complete (Captain completes trip at destination)
    async driverComplete(req, res) {
        try {
            const rideId = normalizeUuid(req.params.id);
            if (!isValidUuid(rideId)) {
                return error(res, "Valid ride ID UUID is required", 400);
            }

            const { actual_distance_km, actual_duration_mins } = req.body;
            const driverUserId = normalizeUuid(req.user.id);
            const completed = await RideModel.completeRide(rideId, driverUserId, {
                actual_distance_km,
                actual_duration_mins
            });

            if (!completed) {
                return error(res, "Cannot complete ride. Check trip status.", 400);
            }

            if (identityDb.pool) {
                try {
                    const userIds = [completed.passenger_user_id, completed.driver_user_id].filter(Boolean);
                    if (userIds.length) {
                        await identityDb.pool.query(
                            `UPDATE users
                             SET total_trips_completed = COALESCE(total_trips_completed, 0) + 1,
                                 updated_at = CURRENT_TIMESTAMP
                             WHERE id = ANY($1::uuid[])`,
                            [userIds]
                        );
                    }
                } catch (statErr) {
                    console.warn(`Trip counter update failed for ride ${rideId}:`, statErr.message);
                }
            }

            let loyaltyPointsAwarded = 0;
            let commissionCharged = 0;
            if (paymentDb.pool) {
                try {
                    const settlement = await paymentDb.settleCompletedRideFinancials({
                        driverUserId,
                        rideId,
                        agreedFare: completed.agreed_fare || completed.passenger_proposed_fare
                    });
                    commissionCharged = settlement.commissionCharged;
                } catch (finErr) {
                    console.warn(`Ride financial settlement skipped for ride ${rideId}:`, finErr.message);
                }
                if (completed.passenger_user_id) {
                    try {
                        const loyaltyResult = await paymentDb.awardRideLoyaltyPoints({
                            customerUserId: completed.passenger_user_id,
                            rideId
                        });
                        if (loyaltyResult.awarded) {
                            loyaltyPointsAwarded = loyaltyResult.points;
                        }
                    } catch (loyaltyErr) {
                        console.warn(`Loyalty points award skipped for ride ${rideId}:`, loyaltyErr.message);
                    }
                }
            }

            const safeRide = sanitizeRideForViewer(completed, driverUserId);
            notifyRideLifecycle({
                eventType: "ride_completed",
                rideId,
                passengerUserId: completed.passenger_user_id,
                driverUserId,
                payload: {
                    ride: safeRide,
                    loyalty_points_awarded: loyaltyPointsAwarded,
                    commission_charged: commissionCharged
                }
            });

            return success(res, "Trip completed successfully. Ready to collect payment and rate passenger.", {
                ...safeRide,
                loyalty_points_awarded: loyaltyPointsAwarded,
                commission_charged: commissionCharged
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/rides/history (User's trip history)
    async getUserRides(req, res) {
        try {
            const { limit, offset, status } = req.query;
            const role = req.user.primary_role === "driver" ? "driver" : "passenger";

            const history = await RideModel.listUserRides(req.user.id, role, {
                limit: parseInt(limit, 10) || 20,
                offset: parseInt(offset, 10) || 0,
                status
            });
            const enrichedHistory = await identityDb.attachDriverSummaries(history);

            return success(res, "Trip history retrieved", enrichedHistory);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = RideController;
