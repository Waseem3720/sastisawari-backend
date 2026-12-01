const RideModel = require("../models/ride.model");
const StopModel = require("../models/stop.model");
const VerticalModel = require("../models/vertical.model");
const { requireRideSettings } = require("../utils/rideSettings");
const { generateOrderId, generateRideOTP, generateParcelPIN } = require("../utils/orderId");
const { success, error } = require("../utils/response");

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

            const { searchTimerSeconds } = await requireRideSettings();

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
            const rideId = req.params.id;
            const ride = await RideModel.findById(rideId);

            if (!ride) return error(res, "Ride not found", 404);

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

            return success(res, "Ride details retrieved", {
                ride,
                stops,
                vertical_details: verticalDetails
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // PUT /api/v1/rides/:id/fare (Edit fare during finding drivers screen - FIND-3)
    async updateFare(req, res) {
        try {
            const rideId = req.params.id;
            const { new_fare } = req.body;

            if (!new_fare || Number(new_fare) <= 0) {
                return error(res, "Valid new fare is required", 400);
            }

            const updated = await RideModel.updateProposedFare(rideId, Number(new_fare));
            if (!updated) {
                return error(res, "Ride not found or is no longer in 'placed' status", 400);
            }

            return success(res, "Proposed fare updated successfully", updated);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/rides/:id/cancel
    async cancelRide(req, res) {
        try {
            const rideId = req.params.id;
            const { reason } = req.body;

            const cancelled_by = req.user.primary_role === "driver" ? "driver" : "passenger";
            const cancelled = await RideModel.cancelRide(rideId, {
                reason: reason || "Cancelled by user",
                cancelled_by
            });

            if (!cancelled) {
                return error(res, "Ride cannot be cancelled at this stage", 400);
            }

            return success(res, "Ride cancelled successfully", cancelled);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/rides/driver/requests (Incoming ride dispatches for online drivers)
    async getNearbyRequests(req, res) {
        try {
            const { vehicle_type_code, service_type } = req.query;
            const requests = await RideModel.listActiveRequestsForDriver({
                vehicle_type_code,
                service_type
            });

            return success(res, "Active incoming requests retrieved", requests);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/rides/:id/arrived (Captain arrived at pickup - DARR-1)
    async driverArrived(req, res) {
        try {
            const rideId = req.params.id;
            const arrived = await RideModel.markArrived(rideId, req.user.id);

            if (!arrived) {
                return error(res, "Cannot mark arrival. Check ride status or driver assignment.", 400);
            }

            return success(res, "Captain has arrived at pickup location. Waiting for passenger...", arrived);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/rides/:id/start (Captain starts trip with OTP/PIN - DARR-3)
    async driverStart(req, res) {
        try {
            const rideId = req.params.id;
            const { otp } = req.body;

            if (!otp) {
                return error(res, "Ride OTP or Parcel PIN is required to start trip", 400);
            }

            const started = await RideModel.startRide(rideId, req.user.id, otp.trim());
            return success(res, "Trip started successfully. Navigation in progress.", started);
        } catch (err) {
            return error(res, err.message, 400);
        }
    },

    // POST /api/v1/rides/:id/complete (Captain completes trip at destination)
    async driverComplete(req, res) {
        try {
            const rideId = req.params.id;
            const { actual_distance_km, actual_duration_mins } = req.body;

            const completed = await RideModel.completeRide(rideId, req.user.id, {
                actual_distance_km,
                actual_duration_mins
            });

            if (!completed) {
                return error(res, "Cannot complete ride. Check trip status.", 400);
            }

            return success(res, "Trip completed successfully. Ready to collect payment and rate passenger.", completed);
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

            return success(res, "Trip history retrieved", history);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = RideController;
