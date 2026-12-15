const IntercityModel = require("../models/intercity.model");
const identityDb = require("../config/identityDb");
const {
    calculateIntercityFareBreakdown,
    normalizeVehicleCode,
    resolveValidatedDistance
} = require("../services/intercityPricing.service");
const { isValidUuid, normalizeUuid } = require("../utils/validation");
const { success, error } = require("../utils/response");

async function resolveCitiesForCalculation(body = {}) {
    const originId = body.origin_city_id ? normalizeUuid(body.origin_city_id) : "";
    const destId = body.destination_city_id ? normalizeUuid(body.destination_city_id) : "";

    let originCity = null;
    let destCity = null;

    if (originId) {
        if (!isValidUuid(originId)) return { errorStatus: 400, errorMessage: "Invalid origin_city_id UUID" };
        originCity = await IntercityModel.findCityById(originId);
        if (!originCity) return { errorStatus: 404, errorMessage: "Origin supported city not found" };
        if (!originCity.is_active) {
            return { errorStatus: 400, errorMessage: `Origin city "${originCity.name}" is inactive and unavailable for Intercity bookings` };
        }
    } else if (body.pickup_latitude != null && body.pickup_longitude != null) {
        originCity = await IntercityModel.findNearestActiveCity(body.pickup_latitude, body.pickup_longitude);
    }

    if (destId) {
        if (!isValidUuid(destId)) return { errorStatus: 400, errorMessage: "Invalid destination_city_id UUID" };
        destCity = await IntercityModel.findCityById(destId);
        if (!destCity) return { errorStatus: 404, errorMessage: "Destination supported city not found" };
        if (!destCity.is_active) {
            return { errorStatus: 400, errorMessage: `Destination city "${destCity.name}" is inactive and unavailable for Intercity bookings` };
        }
    } else if (body.destination_latitude != null && body.destination_longitude != null) {
        destCity = await IntercityModel.findNearestActiveCity(body.destination_latitude, body.destination_longitude);
    }

    if (!originCity || !destCity) {
        return {
            errorStatus: 400,
            errorMessage: "Active supported origin_city_id and destination_city_id are required for Intercity pricing"
        };
    }

    if (originCity.id === destCity.id) {
        return { errorStatus: 400, errorMessage: "Origin and destination cities must be different" };
    }

    return { originCity, destCity };
}

const IntercityController = {
    // --- Admin Cities ---
    async adminListCities(req, res) {
        try {
            const cities = await IntercityModel.listCities({ activeOnly: false });
            return success(res, "Intercity supported cities retrieved", cities);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminCreateCity(req, res) {
        try {
            const city = await IntercityModel.createCity(req.body || {});
            return success(res, "Supported city created", city, 201);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminUpdateCity(req, res) {
        try {
            const city = await IntercityModel.updateCity(req.params.id, req.body || {});
            return success(res, "Supported city updated", city);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminDeleteCity(req, res) {
        try {
            await IntercityModel.deleteCity(req.params.id);
            return success(res, "Supported city deleted");
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // --- Admin Corridors ---
    async adminListCorridors(req, res) {
        try {
            const corridors = await IntercityModel.listCorridors({
                originCityId: req.query.origin_city_id || null,
                destinationCityId: req.query.destination_city_id || null,
                activeOnly: false
            });
            return success(res, "Intercity corridors retrieved", corridors);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminCreateCorridor(req, res) {
        try {
            const body = req.body || {};
            const vehicleCode = normalizeVehicleCode(body.vehicle_type_code);
            if (vehicleCode) {
                const vt = await identityDb.findVehicleTypeByCode(vehicleCode);
                if (!vt) {
                    return error(res, `Unknown vehicle_type_code "${vehicleCode}"`, 400);
                }
            }
            const corridor = await IntercityModel.createCorridor(body);
            return success(res, "Intercity corridor created", corridor, 201);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminUpdateCorridor(req, res) {
        try {
            const body = req.body || {};
            if (body.vehicle_type_code) {
                const vehicleCode = normalizeVehicleCode(body.vehicle_type_code);
                const vt = await identityDb.findVehicleTypeByCode(vehicleCode);
                if (!vt) {
                    return error(res, `Unknown vehicle_type_code "${vehicleCode}"`, 400);
                }
            }
            const corridor = await IntercityModel.updateCorridor(req.params.id, body);
            return success(res, "Intercity corridor updated", corridor);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminDeleteCorridor(req, res) {
        try {
            await IntercityModel.deleteCorridor(req.params.id);
            return success(res, "Intercity corridor deleted");
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // --- Admin Intercity Settings ---
    async adminGetSettings(req, res) {
        try {
            const settings = await IntercityModel.getSettings();
            return success(res, "Intercity settings retrieved", settings);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminUpdateSettings(req, res) {
        try {
            const body = req.body || {};
            if (Array.isArray(body.vehicle_rates)) {
                for (const row of body.vehicle_rates) {
                    const code = normalizeVehicleCode(row?.vehicle_type_code);
                    if (code) {
                        const vt = await identityDb.findVehicleTypeByCode(code);
                        if (!vt) {
                            return error(res, `Unknown vehicle_type_code "${code}" in vehicle_rates`, 400);
                        }
                    }
                }
            }
            const saved = await IntercityModel.upsertSettings(body);
            return success(res, "Intercity settings saved", saved);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // --- Client / Passenger Endpoints ---
    async listActiveCities(req, res) {
        try {
            const cities = await IntercityModel.listCities({ activeOnly: true });
            return success(res, "Active Intercity supported cities retrieved", cities);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async getSharedAvailability(req, res) {
        try {
            const {
                origin_city_id,
                destination_city_id,
                travel_date,
                departure_time_window,
                vehicle_type_code = "car"
            } = req.query || {};

            const cityCheck = await resolveCitiesForCalculation({ origin_city_id, destination_city_id });
            if (cityCheck.errorMessage) {
                return error(res, cityCheck.errorMessage, cityCheck.errorStatus);
            }

            if (!travel_date || !/^\d{4}-\d{2}-\d{2}$/.test(String(travel_date).trim())) {
                return error(res, "Valid travel_date (YYYY-MM-DD) is required", 400);
            }
            if (!departure_time_window || !String(departure_time_window).trim()) {
                return error(res, "departure_time_window is required", 400);
            }

            const vt = await identityDb.findVehicleTypeByCode(vehicle_type_code);
            if (!vt || !vt.is_active) {
                return error(res, `Vehicle type "${vehicle_type_code}" is unavailable or inactive`, 400);
            }

            const settings = await IntercityModel.getSettings();
            const defaultTotalSeats = settings.shared_use_vehicle_seating_capacity !== false
                ? Number(vt.seating_capacity || 4)
                : Number(settings.shared_max_seats_per_booking || 4);

            const availability = await IntercityModel.peekSharedAvailability({
                originCityId: cityCheck.originCity.id,
                destinationCityId: cityCheck.destCity.id,
                travelDate: String(travel_date).trim(),
                departureTimeWindow: String(departure_time_window).trim(),
                vehicleTypeCode: vt.code,
                defaultTotalSeats
            });

            return success(res, "Shared seat availability retrieved", {
                origin_city: cityCheck.originCity,
                destination_city: cityCheck.destCity,
                vehicle_type_code: vt.code,
                travel_date: String(travel_date).trim(),
                departure_time_window: String(departure_time_window).trim(),
                ...availability
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async estimateFare(req, res) {
        try {
            const body = req.body || {};
            const cityCheck = await resolveCitiesForCalculation(body);
            if (cityCheck.errorMessage) {
                return error(res, cityCheck.errorMessage, cityCheck.errorStatus);
            }

            const vehicleCode = normalizeVehicleCode(body.vehicle_type_code);
            if (!vehicleCode) {
                return error(res, "vehicle_type_code is required", 400);
            }
            const vt = await identityDb.findVehicleTypeByCode(vehicleCode);
            if (!vt || !vt.is_active) {
                return error(res, `Vehicle type "${vehicleCode}" is unknown or inactive`, 400);
            }

            const { originCity, destCity } = cityCheck;
            const distanceInfo = resolveValidatedDistance({
                originCity,
                destinationCity: destCity,
                requestedDistanceKm: body.estimated_distance_km,
                pickupLatitude: body.pickup_latitude,
                pickupLongitude: body.pickup_longitude,
                destinationLatitude: body.destination_latitude,
                destinationLongitude: body.destination_longitude
            });

            const [corridor, settings] = await Promise.all([
                IntercityModel.findMatchingActiveCorridor({
                    originCityId: originCity.id,
                    destinationCityId: destCity.id,
                    vehicleTypeCode: vt.code
                }),
                IntercityModel.getSettings()
            ]);

            const rideType = String(body.ride_type || "personal").trim().toLowerCase();
            let availableSeats = null;
            if (rideType === "shared" && body.travel_date && body.departure_time_window) {
                const defaultTotalSeats = settings.shared_use_vehicle_seating_capacity !== false
                    ? Number(vt.seating_capacity || 4)
                    : Number(settings.shared_max_seats_per_booking || 4);
                const avail = await IntercityModel.peekSharedAvailability({
                    originCityId: originCity.id,
                    destinationCityId: destCity.id,
                    travelDate: String(body.travel_date).trim(),
                    departureTimeWindow: String(body.departure_time_window).trim(),
                    vehicleTypeCode: vt.code,
                    defaultTotalSeats
                });
                availableSeats = avail.remaining_seats;
            }

            const breakdown = calculateIntercityFareBreakdown({
                corridor,
                settings,
                distanceKm: distanceInfo.distance_km,
                vehicleTypeCode: vt.code,
                vehicleSeatingCapacity: vt.seating_capacity,
                rideType,
                seatsRequested: body.seats_requested ?? 1,
                availableSeats
            });

            return success(res, "Intercity fare estimate calculated", {
                origin_city: originCity,
                destination_city: destCity,
                vehicle_type: {
                    id: vt.id,
                    code: vt.code,
                    title: vt.title,
                    seating_capacity: Number(vt.seating_capacity)
                },
                distance: distanceInfo,
                available_seats: availableSeats,
                ...breakdown
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    }
};

module.exports = { IntercityController, resolveCitiesForCalculation };
