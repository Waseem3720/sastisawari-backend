const LocationModel = require("../models/location.model");
const { fetchRideContext, fetchMapConfig, isValidUuid, normalizeUuid } = require("../utils/rideContext");
const { success, error } = require("../utils/response");

const ACTIVE_TRIP_STATUSES = new Set(["accepted", "arrived", "ongoing"]);

function parseLatLngPair(raw, fieldName) {
    const parts = String(raw || "").split(",").map((s) => s.trim());
    if (parts.length !== 2) {
        const err = new Error(`${fieldName} must be in 'lat,lng' format`);
        err.statusCode = 400;
        throw err;
    }
    const lat = Number(parts[0]);
    const lng = Number(parts[1]);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
        const err = new Error(`${fieldName} contains invalid latitude or longitude coordinates`);
        err.statusCode = 400;
        throw err;
    }
    return { lat, lng };
}

function parseWaypoints(raw) {
    if (!raw) return [];
    return String(raw)
        .split("|")
        .map((chunk) => chunk.trim())
        .filter(Boolean)
        .map((chunk) => parseLatLngPair(chunk, "waypoints"));
}

async function resolveActiveMapProvider() {
    const cfg = (await fetchMapConfig()) || {};
    if (cfg.enabled === false) {
        const err = new Error("Map services are disabled in Dashboard Settings");
        err.statusCode = 503;
        throw err;
    }
    return {
        cfg,
        mapType: cfg.mapType === "Google Map" ? "Google Map" : "Mapbox"
    };
}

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

    // GET /api/v1/location/rides/:rideId/driver (Snapshot of assigned driver's live location for active ride)
    async getRideDriverLocation(req, res) {
        try {
            const rideId = normalizeUuid(req.params.rideId);
            if (!isValidUuid(rideId)) {
                return error(res, "Valid rideId UUID is required", 400);
            }

            const context = await fetchRideContext(rideId);
            const ride = context.ride;
            const callerId = normalizeUuid(req.user.id);
            const isPassenger = normalizeUuid(ride.passenger_user_id) === callerId;
            const isAssignedDriver = Boolean(ride.driver_user_id) && normalizeUuid(ride.driver_user_id) === callerId;
            const isStaff = ["admin", "dispatcher", "support", "manager"].includes(req.user.primary_role);

            if (!isPassenger && !isAssignedDriver && !isStaff) {
                return error(res, "Only trip participants can view live driver location", 403);
            }

            const driverUserId = ride.driver_user_id ? normalizeUuid(ride.driver_user_id) : null;
            const isActiveTrip = Boolean(driverUserId && ACTIVE_TRIP_STATUSES.has(ride.status));
            if (!isActiveTrip) {
                return success(res, "Assigned driver live location retrieved", {
                    ride_id: rideId,
                    ride_status: ride.status,
                    driver_user_id: driverUserId,
                    tracking_active: false,
                    latitude: null,
                    longitude: null,
                    heading_degrees: null,
                    speed_kmh: null,
                    vehicle_type_code: null,
                    is_online: false,
                    last_ping_at: null
                });
            }

            const loc = await LocationModel.getDriverLocation(driverUserId);
            return success(res, "Assigned driver live location retrieved", {
                ride_id: rideId,
                ride_status: ride.status,
                driver_user_id: driverUserId,
                tracking_active: true,
                latitude: loc?.latitude ?? null,
                longitude: loc?.longitude ?? null,
                heading_degrees: loc?.heading_degrees ?? null,
                speed_kmh: loc?.speed_kmh ?? null,
                vehicle_type_code: loc?.vehicle_type_code || ride.vehicle_type_code || null,
                is_online: Boolean(loc?.is_online),
                last_ping_at: loc?.last_ping_at || null
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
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

            const { cfg, mapType } = await resolveActiveMapProvider();

            if (mapType === "Google Map") {
                const key = String(cfg.googleServerKey || cfg.googleKey || "").trim();
                if (!key) return error(res, "Google Maps API key is not configured in Dashboard Settings", 503);
                const base = (process.env.GOOGLE_MAPS_API_BASE_URL || "https://maps.googleapis.com").replace(/\/+$/, "");
                const coords = address ? null : parseLatLngPair(latlng, "latlng");
                const qs = address
                    ? `address=${encodeURIComponent(String(address).trim())}`
                    : `latlng=${encodeURIComponent(`${coords.lat},${coords.lng}`)}`;
                const gRes = await fetch(`${base}/maps/api/geocode/json?${qs}&key=${encodeURIComponent(key)}`, {
                    signal: AbortSignal.timeout(8000)
                });
                const data = await gRes.json().catch(() => ({}));
                if (!gRes.ok || (data.status && !["OK", "ZERO_RESULTS"].includes(data.status))) {
                    return error(res, `Google Geocoding error: ${data.error_message || data.status || gRes.status}`, 502);
                }
                return success(res, "Geocoding result retrieved", { provider: "Google Map", results: data.results || [] });
            }

            const token = String(cfg.mapboxToken || "").trim();
            if (!token) return error(res, "Mapbox token is not configured in Dashboard Settings", 503);
            const base = (process.env.MAPBOX_API_BASE_URL || "https://api.mapbox.com").replace(/\/+$/, "");

            // Mapbox forward search uses encoded address text; reverse lookup requires literal lng,lat order
            let querySegment;
            if (latlng && !address) {
                const { lat, lng } = parseLatLngPair(latlng, "latlng");
                querySegment = `${lng},${lat}`;
            } else {
                querySegment = encodeURIComponent(String(address).trim());
            }

            const mRes = await fetch(
                `${base}/geocoding/v5/mapbox.places/${querySegment}.json?access_token=${encodeURIComponent(token)}`,
                { signal: AbortSignal.timeout(8000) }
            );
            const data = await mRes.json().catch(() => ({}));
            if (!mRes.ok) {
                return error(res, `Mapbox Geocoding error: ${data.message || mRes.status}`, 502);
            }
            return success(res, "Geocoding result retrieved", { provider: "Mapbox", features: data.features || [] });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // GET /api/v1/location/directions?origin=lat,lng&destination=lat,lng(&waypoints=lat,lng|lat,lng)
    async directions(req, res) {
        try {
            const { origin, destination, waypoints } = req.query;
            if (!origin || !destination) {
                return error(res, "origin and destination query parameters are required", 400);
            }

            const { cfg, mapType } = await resolveActiveMapProvider();
            const o = parseLatLngPair(origin, "origin");
            const d = parseLatLngPair(destination, "destination");
            const wpList = parseWaypoints(waypoints);

            if (mapType === "Google Map") {
                const key = String(cfg.googleServerKey || cfg.googleKey || "").trim();
                if (!key) return error(res, "Google Maps API key is not configured in Dashboard Settings", 503);
                const base = (process.env.GOOGLE_MAPS_API_BASE_URL || "https://maps.googleapis.com").replace(/\/+$/, "");
                const wpParam = wpList.length
                    ? `&waypoints=${encodeURIComponent(wpList.map((w) => `${w.lat},${w.lng}`).join("|"))}`
                    : "";
                const url = `${base}/maps/api/directions/json?origin=${encodeURIComponent(`${o.lat},${o.lng}`)}&destination=${encodeURIComponent(`${d.lat},${d.lng}`)}${wpParam}&key=${encodeURIComponent(key)}`;
                const gRes = await fetch(url, { signal: AbortSignal.timeout(8000) });
                const data = await gRes.json().catch(() => ({}));
                if (!gRes.ok || (data.status && !["OK", "ZERO_RESULTS"].includes(data.status))) {
                    return error(res, `Google Directions error: ${data.error_message || data.status || gRes.status}`, 502);
                }
                return success(res, "Directions retrieved", { provider: "Google Map", routes: data.routes || [] });
            }

            const token = String(cfg.mapboxToken || "").trim();
            if (!token) return error(res, "Mapbox token is not configured in Dashboard Settings", 503);
            const base = (process.env.MAPBOX_API_BASE_URL || "https://api.mapbox.com").replace(/\/+$/, "");
            const coords = [o, ...wpList, d].map((p) => `${p.lng},${p.lat}`).join(";");

            const mRes = await fetch(
                `${base}/directions/v5/mapbox/driving/${coords}?geometries=geojson&overview=full&steps=true&access_token=${encodeURIComponent(token)}`,
                { signal: AbortSignal.timeout(8000) }
            );
            const data = await mRes.json().catch(() => ({}));
            if (!mRes.ok) {
                return error(res, `Mapbox Directions error: ${data.message || mRes.status}`, 502);
            }
            return success(res, "Directions retrieved", { provider: "Mapbox", routes: data.routes || [] });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    }
};

module.exports = LocationController;
