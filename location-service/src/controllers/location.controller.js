const LocationModel = require("../models/location.model");
const { success, error } = require("../utils/response");

const LocationController = {
    // POST /api/v1/location/ping (Driver app sends real-time GPS telemetry)
    async pingLocation(req, res) {
        try {
            const {
                latitude,
                longitude,
                heading_degrees,
                speed_kmh,
                vehicle_type_code,
                is_online = true,
                current_ride_id
            } = req.body;

            const lat = Number(latitude);
            const lng = Number(longitude);
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
                return error(res, "Valid numeric latitude and longitude are required", 400);
            }
            if (!vehicle_type_code || !String(vehicle_type_code).trim()) {
                return error(res, "vehicle_type_code is required", 400);
            }

            const updated = await LocationModel.upsertLocation({
                driver_user_id: req.user.id,
                vehicle_type_code: String(vehicle_type_code).trim(),
                latitude: lat,
                longitude: lng,
                heading_degrees: Number(heading_degrees) || 0.0,
                speed_kmh: Number(speed_kmh) || 0.0,
                is_online: Boolean(is_online),
                current_ride_id: current_ride_id || null
            });

            // If on an active trip, append historical breadcrumb
            if (current_ride_id) {
                await LocationModel.saveBreadcrumb({
                    ride_id: current_ride_id,
                    driver_user_id: req.user.id,
                    latitude: lat,
                    longitude: lng,
                    speed_kmh: Number(speed_kmh) || 0.0
                });
            }

            return success(res, "Location telemetry ping recorded", {
                driver_id: req.user.id,
                latitude: updated.latitude,
                longitude: updated.longitude,
                is_online: updated.is_online
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/location/nearby-drivers (Passenger map pins discovery)
    async getNearbyDrivers(req, res) {
        try {
            const { latitude, longitude, vehicle_type_code, radius } = req.query;

            const lat = Number(latitude);
            const lng = Number(longitude);
            const radiusMeters = parseInt(radius, 10);

            if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
                return error(res, "Valid current passenger latitude and longitude are required", 400);
            }
            if (!Number.isInteger(radiusMeters) || radiusMeters <= 0) {
                return error(res, "Valid positive radius (in meters) is required", 400);
            }

            const drivers = await LocationModel.findNearbyDrivers({
                latitude: lat,
                longitude: lng,
                vehicle_type_code: vehicle_type_code || null,
                radiusMeters,
                limit: 50
            });

            return success(res, "Nearby active drivers retrieved", drivers);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/location/breadcrumbs/:rideId
    async getBreadcrumbs(req, res) {
        try {
            const rideId = req.params.rideId;
            const breadcrumbs = await LocationModel.getBreadcrumbs(rideId);
            return success(res, "Trip breadcrumbs retrieved", breadcrumbs);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = LocationController;
