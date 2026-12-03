const LocationModel = require("../models/location.model");
const { fetchRideContext, fetchMapConfig, isValidUuid, normalizeUuid } = require("../utils/rideContext");
const { success, error } = require("../utils/response");

const ACTIVE_TRIP_STATUSES = new Set(["accepted", "arrived", "ongoing"]);

const LocationController = {
    // POST /api/v1/location/ping (Driver app sends real-time GPS telemetry)
    async pingLocation(req, res) {
        try {
            if (!req.user || req.user.primary_role !== "driver") {
                return error(res, "Access restricted to drivers", 403);
            }

            const {
                latitude,
                longitude,
                heading_degrees,
                speed_kmh,
                vehicle_type_code,
                is_online = true,
                current_ride_id
            } = req.body || {};

            const lat = Number(latitude);
            const lng = Number(longitude);
            if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
                return error(res, "Valid numeric latitude (-90..90) and longitude (-180..180) are required", 400);
            }
            if (!vehicle_type_code || !String(vehicle_type_code).trim()) {
                return error(res, "vehicle_type_code is required", 400);
            }

            const driverId = normalizeUuid(req.user.id);
            let normalizedRideId = null;
            if (current_ride_id) {
                normalizedRideId = normalizeUuid(current_ride_id);
                if (!isValidUuid(normalizedRideId)) {
                    return error(res, "Valid current_ride_id UUID is required", 400);
                }

                const context = await fetchRideContext(normalizedRideId);
                const ride = context.ride;
                if (!ride.driver_user_id || normalizeUuid(ride.driver_user_id) !== driverId) {
                    return error(res, "You are not the assigned driver for this ride", 403);
                }
                if (!ACTIVE_TRIP_STATUSES.has(ride.status)) {
                    return error(res, `Cannot stream trip telemetry when ride status is '${ride.status}'`, 400);
                }
            }

            const updated = await LocationModel.upsertLocation({
                driver_user_id: driverId,
                vehicle_type_code: String(vehicle_type_code).trim(),
                latitude: lat,
                longitude: lng,
                heading_degrees: Number(heading_degrees) || 0.0,
                speed_kmh: Number(speed_kmh) || 0.0,
                is_online: Boolean(is_online),
                current_ride_id: normalizedRideId
            });

            // If on an active trip, append historical breadcrumb and broadcast live location
            if (normalizedRideId) {
                await LocationModel.saveBreadcrumb({
                    ride_id: normalizedRideId,
                    driver_user_id: driverId,
                    latitude: lat,
                    longitude: lng,
                    speed_kmh: Number(speed_kmh) || 0.0
                });

                const io = req.app.get("io");
                if (io) {
                    io.to(`ride_${normalizedRideId}`).emit("live_driver_location", {
                        rideId: normalizedRideId,
                        latitude: lat,
                        longitude: lng,
                        heading: Number(heading_degrees) || 0.0,
                        speed: Number(speed_kmh) || 0.0,
                        timestamp: new Date().toISOString()
                    });
                }
            }

            return success(res, "Location telemetry ping recorded", {
                driver_id: driverId,
                latitude: updated.latitude,
                longitude: updated.longitude,
                is_online: updated.is_online
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // GET /api/v1/location/nearby-drivers (Passenger map pins discovery)
    async getNearbyDrivers(req, res) {
        try {
            const { latitude, longitude, vehicle_type_code, radius } = req.query;

            const lat = Number(latitude);
            const lng = Number(longitude);
            const radiusMeters = parseInt(radius, 10);

            if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
                return error(res, "Valid current passenger latitude (-90..90) and longitude (-180..180) are required", 400);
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
            const rideId = normalizeUuid(req.params.rideId);
            if (!isValidUuid(rideId)) {
                return error(res, "Valid rideId UUID is required", 400);
            }

            const context = await fetchRideContext(rideId);
            const callerId = normalizeUuid(req.user.id);
            const ride = context.ride;
            const isParticipant = normalizeUuid(ride.passenger_user_id) === callerId
                || (Boolean(ride.driver_user_id) && normalizeUuid(ride.driver_user_id) === callerId);
            const isStaff = ["admin", "dispatcher", "support", "manager"].includes(req.user.primary_role);

            if (!isParticipant && !isStaff) {
                return error(res, "Only trip participants can view route breadcrumbs", 403);
            }

            const breadcrumbs = await LocationModel.getBreadcrumbs(rideId);
            return success(res, "Trip breadcrumbs retrieved", breadcrumbs);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // GET /api/v1/location/geocode?address=... (or ?latlng=lat,lng)
    async geocode(req, res) {
        try {
            const { address, latlng } = req.query;
            if (!address && !latlng) {
                return error(res, "address or latlng query parameter is required", 400);
            }

            const cfg = (await fetchMapConfig()) || {};
            if (cfg.enabled === false) {
                return error(res, "Map services are disabled in Dashboard Settings", 503);
            }
            const mapType = String(cfg.mapType || "Google Map");

            if (mapType === "Google Map") {
                const key = String(cfg.googleServerKey || cfg.googleKey || "").trim();
                if (!key) return error(res, "Google Maps API key is not configured in Dashboard Settings", 503);
                const base = (process.env.GOOGLE_MAPS_API_BASE_URL || "https://maps.googleapis.com").replace(/\/+$/, "");
                const qs = address
                    ? `address=${encodeURIComponent(String(address))}`
                    : `latlng=${encodeURIComponent(String(latlng))}`;
                const gRes = await fetch(`${base}/maps/api/geocode/json?${qs}&key=${encodeURIComponent(key)}`, {
                    signal: AbortSignal.timeout(8000)
                });
                const data = await gRes.json().catch(() => ({}));
                if (!gRes.ok || (data.status && !["OK", "ZERO_RESULTS"].includes(data.status))) {
                    return error(res, `Google Geocoding error: ${data.error_message || data.status || gRes.status}`, 502);
                }
                return success(res, "Geocoding result retrieved", { provider: "Google Map", results: data.results || [] });
            }

            if (mapType === "Mapbox") {
                const token = String(cfg.mapboxToken || "").trim();
                if (!token) return error(res, "Mapbox token is not configured in Dashboard Settings", 503);
                const base = (process.env.MAPBOX_API_BASE_URL || "https://api.mapbox.com").replace(/\/+$/, "");
                const query = encodeURIComponent(String(address || latlng));
                const mRes = await fetch(`${base}/geocoding/v5/mapbox.places/${query}.json?access_token=${encodeURIComponent(token)}`, {
                    signal: AbortSignal.timeout(8000)
                });
                const data = await mRes.json().catch(() => ({}));
                if (!mRes.ok) {
                    return error(res, `Mapbox Geocoding error: ${data.message || mRes.status}`, 502);
                }
                return success(res, "Geocoding result retrieved", { provider: "Mapbox", features: data.features || [] });
            }

            return error(res, `Server-side geocoding requires Google Map or Mapbox configured in Dashboard (current: ${mapType})`, 503);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // GET /api/v1/location/directions?origin=lat,lng&destination=lat,lng
    async directions(req, res) {
        try {
            const { origin, destination } = req.query;
            if (!origin || !destination) {
                return error(res, "origin and destination query parameters are required", 400);
            }

            const cfg = (await fetchMapConfig()) || {};
            if (cfg.enabled === false) {
                return error(res, "Map services are disabled in Dashboard Settings", 503);
            }
            const mapType = String(cfg.mapType || "Google Map");

            if (mapType === "Google Map") {
                const key = String(cfg.googleServerKey || cfg.googleKey || "").trim();
                if (!key) return error(res, "Google Maps API key is not configured in Dashboard Settings", 503);
                const base = (process.env.GOOGLE_MAPS_API_BASE_URL || "https://maps.googleapis.com").replace(/\/+$/, "");
                const url = `${base}/maps/api/directions/json?origin=${encodeURIComponent(String(origin))}&destination=${encodeURIComponent(String(destination))}&key=${encodeURIComponent(key)}`;
                const gRes = await fetch(url, { signal: AbortSignal.timeout(8000) });
                const data = await gRes.json().catch(() => ({}));
                if (!gRes.ok || (data.status && !["OK", "ZERO_RESULTS"].includes(data.status))) {
                    return error(res, `Google Directions error: ${data.error_message || data.status || gRes.status}`, 502);
                }
                return success(res, "Directions retrieved", { provider: "Google Map", routes: data.routes || [] });
            }

            if (mapType === "Mapbox") {
                const token = String(cfg.mapboxToken || "").trim();
                if (!token) return error(res, "Mapbox token is not configured in Dashboard Settings", 503);
                const base = (process.env.MAPBOX_API_BASE_URL || "https://api.mapbox.com").replace(/\/+$/, "");
                const coords = `${encodeURIComponent(String(origin))};${encodeURIComponent(String(destination))}`;
                const mRes = await fetch(`${base}/directions/v5/mapbox/driving/${coords}?geometries=geojson&access_token=${encodeURIComponent(token)}`, {
                    signal: AbortSignal.timeout(8000)
                });
                const data = await mRes.json().catch(() => ({}));
                if (!mRes.ok) {
                    return error(res, `Mapbox Directions error: ${data.message || mRes.status}`, 502);
                }
                return success(res, "Directions retrieved", { provider: "Mapbox", routes: data.routes || [] });
            }

            return error(res, `Server-side directions requires Google Map or Mapbox configured in Dashboard (current: ${mapType})`, 503);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    }
};

module.exports = LocationController;
