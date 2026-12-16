const db = require("../config/db");
const RideModel = require("../models/ride.model");
const StopModel = require("../models/stop.model");
const VerticalModel = require("../models/vertical.model");
const CabModel = require("../models/cab.model");
const IntercityModel = require("../models/intercity.model");
const ServiceModel = require("../models/service.model");
const { computeCabEstimateInternal } = require("./cab.controller");
const { validateLatLng, validateAndNormalizeStops } = require("../services/cabPricing.service");
const { resolveCitiesForCalculation } = require("./intercity.controller");
const {
    calculateIntercityFareBreakdown,
    normalizeVehicleCode,
    resolveValidatedDistance
} = require("../services/intercityPricing.service");
const identityDb = require("../config/identityDb");
const paymentDb = require("../config/paymentDb");
const SettlementService = require("../services/settlement.service");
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

const VALID_PAYMENT_METHODS = new Set(["cash", "wallet", "easypaisa", "jazzcash"]);

function parsePaymentMethodAndSchedule(body = {}, verticalInput = {}) {
    const rawPm = body.payment_method ?? verticalInput?.payment_method ?? "cash";
    const paymentMethod = String(rawPm || "cash").trim().toLowerCase();
    if (!VALID_PAYMENT_METHODS.has(paymentMethod)) {
        return { errorMessage: `Invalid payment_method "${paymentMethod}". Must be one of: cash, wallet, easypaisa, jazzcash` };
    }

    const rawScheduledAt = body.scheduled_pickup_at ?? verticalInput?.scheduled_pickup_at ?? verticalInput?.pickup_at ?? null;
    let scheduledPickupAt = null;
    if (rawScheduledAt !== null && rawScheduledAt !== undefined && String(rawScheduledAt).trim() !== "") {
        const parsedScheduled = new Date(rawScheduledAt);
        if (Number.isNaN(parsedScheduled.getTime())) {
            return { errorMessage: "scheduled_pickup_at must be a valid ISO-8601 timestamp" };
        }
        if (parsedScheduled.getTime() <= Date.now()) {
            return { errorMessage: "scheduled_pickup_at must be in the future" };
        }
        scheduledPickupAt = parsedScheduled.toISOString();
    }

    return { paymentMethod, scheduledPickupAt };
}

async function createCabBooking({ req, res, body, searchTimerSeconds, minAcceptAmount }) {
    if (req.user?.primary_role !== "passenger") {
        return error(res, "Access restricted to passengers", 403);
    }

    const serviceRow = await ServiceModel.findRowByIdentifier("svc-cab").catch(() => null);
    if (serviceRow?.data?.status === false) {
        return error(res, "Cab service is currently disabled", 400);
    }

    if (!body.pickup_address || !String(body.pickup_address).trim()) {
        return error(res, "Pickup address is required", 400);
    }
    if (!body.destination_address || !String(body.destination_address).trim()) {
        return error(res, "Destination address is required", 400);
    }

    const verticalInput = body.vertical_data && typeof body.vertical_data === "object" ? body.vertical_data : {};
    const { paymentMethod, scheduledPickupAt, errorMessage } = parsePaymentMethodAndSchedule(body, verticalInput);
    if (errorMessage) {
        return error(res, errorMessage, 400);
    }

    const estimate = await computeCabEstimateInternal({
        vehicleTypeCode: body.vehicle_type_code,
        pickupLat: body.pickup_latitude,
        pickupLng: body.pickup_longitude,
        destLat: body.destination_latitude,
        destLng: body.destination_longitude,
        stops: body.stops || [],
        estimatedDistanceKm: body.estimated_distance_km,
        estimatedDurationMins: body.estimated_duration_mins,
        requireRule: false
    });

    const hasProposed =
        body.passenger_proposed_fare !== undefined
        && body.passenger_proposed_fare !== null
        && body.passenger_proposed_fare !== "";
    const proposedFare = hasProposed
        ? Number(body.passenger_proposed_fare)
        : (estimate.breakdown ? estimate.breakdown.recommended_fare : NaN);

    if (!Number.isFinite(proposedFare) || proposedFare <= 0) {
        return error(res, "Valid passenger proposed fare is required", 400);
    }
    if (minAcceptAmount > 0 && proposedFare < minAcceptAmount) {
        return error(res, `Minimum ride amount is Rs ${minAcceptAmount}`, 400);
    }
    if (
        estimate.breakdown
        && estimate.breakdown.min_allowed_bid_fare > 0
        && proposedFare < estimate.breakdown.min_allowed_bid_fare
    ) {
        return error(
            res,
            `Proposed fare cannot be below minimum allowed fare (Rs ${estimate.breakdown.min_allowed_bid_fare})`,
            400
        );
    }

    const idempotencyKey = String(req.headers["idempotency-key"] || body.idempotency_key || "").trim() || null;
    const order_id = generateOrderId();
    const start_otp = generateRideOTP();

    const client = await db.pool.connect();
    try {
        await client.query("BEGIN");

        if (idempotencyKey) {
            const replayRide = await RideModel.findByPassengerIdempotencyKey(req.user.id, idempotencyKey, client);
            if (replayRide) {
                await client.query("COMMIT");
                const [existingStops, existingCabDetails] = await Promise.all([
                    StopModel.getStops(replayRide.id),
                    CabModel.getCabBookingDetails(replayRide.id)
                ]);
                return success(res, "Cab booking already created for this request", {
                    ride: replayRide,
                    stops: existingStops,
                    cab_details: existingCabDetails,
                    vertical_details: existingCabDetails,
                    recommended_fare: existingCabDetails ? existingCabDetails.recommended_fare : null,
                    search_timer_seconds: searchTimerSeconds,
                    idempotent_replay: true
                }, 200);
            }
        }

        const ride = await RideModel.createRide({
            order_id,
            service_type: "cab",
            passenger_user_id: req.user.id,
            vehicle_type_code: estimate.vt.code,
            pickup_address: String(body.pickup_address).trim(),
            pickup_latitude: estimate.routeInfo.pickup.lat,
            pickup_longitude: estimate.routeInfo.pickup.lng,
            destination_address: String(body.destination_address).trim(),
            destination_latitude: estimate.routeInfo.destination.lat,
            destination_longitude: estimate.routeInfo.destination.lng,
            estimated_distance_km: estimate.routeInfo.distance_km,
            estimated_duration_mins: estimate.routeInfo.duration_mins,
            passenger_proposed_fare: Number(proposedFare.toFixed(2)),
            surge_multiplier: estimate.surgeMultiplier,
            ride_start_otp: start_otp,
            auto_accept_enabled: Boolean(body.auto_accept_enabled),
            zone_id: estimate.zone ? estimate.zone.id : null,
            scheduled_pickup_at: scheduledPickupAt,
            idempotency_key: idempotencyKey,
            payment_method: paymentMethod,
            payment_status: "pending"
        }, client);

        const insertedStops = estimate.routeInfo.stops.length > 0
            ? await StopModel.addStops(ride.id, estimate.routeInfo.stops, client)
            : [];

        let cabDetails = null;
        if (estimate.breakdown) {
            cabDetails = await CabModel.saveCabBookingDetails(ride.id, {
                zone_id: estimate.zone ? estimate.zone.id : null,
                zone_name: estimate.zone ? estimate.zone.name : null,
                pricing_source: estimate.breakdown.pricing_source,
                recommended_fare: estimate.breakdown.recommended_fare,
                min_allowed_fare: estimate.breakdown.min_allowed_bid_fare,
                surge_multiplier: estimate.breakdown.surge_multiplier,
                night_surcharge_applied: estimate.breakdown.night_surcharge_applied,
                fare_breakdown: estimate.breakdown
            }, client);
        }

        await client.query("COMMIT");
        return success(res, "Ride requested successfully. Searching for nearby captains...", {
            ride,
            stops: insertedStops,
            cab_details: cabDetails,
            vertical_details: cabDetails,
            recommended_fare: cabDetails ? cabDetails.recommended_fare : null,
            search_timer_seconds: searchTimerSeconds
        }, 201);
    } catch (err) {
        await client.query("ROLLBACK").catch(() => { });
        throw err;
    } finally {
        client.release();
    }
}

async function createIntercityBooking({ req, res, body, searchTimerSeconds, minAcceptAmount }) {
    if (req.user?.primary_role !== "passenger") {
        return error(res, "Access restricted to passengers", 403);
    }

    const serviceRow = await ServiceModel.findRowByIdentifier("svc-city-to-city").catch(() => null);
    if (serviceRow?.data?.status === false) {
        return error(res, "Intercity service is currently disabled", 400);
    }

    const verticalInput = body.vertical_data && typeof body.vertical_data === "object" ? body.vertical_data : {};
    const vehicleCode = normalizeVehicleCode(body.vehicle_type_code);
    if (!vehicleCode) {
        return error(res, "vehicle_type_code is required", 400);
    }
    const vt = await identityDb.findVehicleTypeByCode(vehicleCode);
    if (!vt || !vt.is_active) {
        return error(res, `Vehicle type "${vehicleCode}" is unknown or inactive`, 400);
    }

    const cityCheck = await resolveCitiesForCalculation({
        origin_city_id: body.origin_city_id ?? verticalInput.origin_city_id,
        destination_city_id: body.destination_city_id ?? verticalInput.destination_city_id,
        pickup_latitude: body.pickup_latitude,
        pickup_longitude: body.pickup_longitude,
        destination_latitude: body.destination_latitude,
        destination_longitude: body.destination_longitude
    });
    if (cityCheck.errorMessage) {
        return error(res, cityCheck.errorMessage, cityCheck.errorStatus);
    }
    const { originCity, destCity } = cityCheck;

    const rawScheduledAt = body.scheduled_pickup_at ?? verticalInput.scheduled_pickup_at ?? null;
    let scheduledPickupAt = null;
    if (rawScheduledAt !== null && rawScheduledAt !== undefined && String(rawScheduledAt).trim() !== "") {
        const parsedScheduled = new Date(rawScheduledAt);
        if (Number.isNaN(parsedScheduled.getTime())) {
            return error(res, "scheduled_pickup_at must be a valid ISO-8601 timestamp", 400);
        }
        if (parsedScheduled.getTime() <= Date.now()) {
            return error(res, "scheduled_pickup_at must be in the future", 400);
        }
        scheduledPickupAt = parsedScheduled.toISOString();
    }

    let travelDate = verticalInput.travel_date ? String(verticalInput.travel_date).trim() : "";
    if (!travelDate && scheduledPickupAt) {
        travelDate = scheduledPickupAt.slice(0, 10);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(travelDate)) {
        return error(res, "Valid travel_date (YYYY-MM-DD) is required for Intercity bookings", 400);
    }
    if (scheduledPickupAt) {
        const schedDayMs = Date.parse(`${scheduledPickupAt.slice(0, 10)}T00:00:00Z`);
        const travelDayMs = Date.parse(`${travelDate}T00:00:00Z`);
        if (Math.abs(schedDayMs - travelDayMs) > 86400000) {
            return error(res, "travel_date must align with scheduled_pickup_at", 400);
        }
    }
    const todayUtc = new Date().toISOString().slice(0, 10);
    if (travelDate < todayUtc) {
        return error(res, "travel_date cannot be in the past", 400);
    }

    const departureWindow = String(verticalInput.departure_time_window || "").trim();
    if (!departureWindow) {
        return error(res, "departure_time_window is required for Intercity bookings", 400);
    }

    const rideType = String(verticalInput.ride_type || "personal").trim().toLowerCase();
    const distanceInfo = resolveValidatedDistance({
        originCity,
        destinationCity: destCity,
        requestedDistanceKm: body.estimated_distance_km,
        pickupLatitude: body.pickup_latitude,
        pickupLongitude: body.pickup_longitude,
        destinationLatitude: body.destination_latitude,
        destinationLongitude: body.destination_longitude
    });

    const rawIdempotency = req.get("Idempotency-Key") || body.idempotency_key || null;
    const idempotencyKey = rawIdempotency ? String(rawIdempotency).trim().slice(0, 120) : null;

    if (idempotencyKey) {
        const existingRide = await RideModel.findByPassengerIdempotencyKey(req.user.id, idempotencyKey);
        if (existingRide) {
            const [existingStops, existingVertical] = await Promise.all([
                StopModel.getStops(existingRide.id),
                VerticalModel.getCityToCityDetails(existingRide.id)
            ]);
            return success(res, "Intercity booking already created for this request", {
                ride: existingRide,
                stops: existingStops,
                vertical_details: existingVertical,
                search_timer_seconds: searchTimerSeconds,
                idempotent_replay: true
            }, 200);
        }
    }

    const [corridor, settings] = await Promise.all([
        IntercityModel.findMatchingActiveCorridor({
            originCityId: originCity.id,
            destinationCityId: destCity.id,
            vehicleTypeCode: vt.code
        }),
        IntercityModel.getSettings()
    ]);

    const breakdown = calculateIntercityFareBreakdown({
        corridor,
        settings,
        distanceKm: distanceInfo.distance_km,
        vehicleTypeCode: vt.code,
        vehicleSeatingCapacity: vt.seating_capacity,
        rideType,
        seatsRequested: verticalInput.seats_requested ?? 1
    });

    const proposedFare =
        body.passenger_proposed_fare !== undefined &&
            body.passenger_proposed_fare !== null &&
            body.passenger_proposed_fare !== ""
            ? Number(body.passenger_proposed_fare)
            : breakdown.estimated_fare_total;

    if (!Number.isFinite(proposedFare) || proposedFare <= 0) {
        return error(res, "Valid passenger proposed fare is required", 400);
    }
    if (minAcceptAmount > 0 && proposedFare < minAcceptAmount) {
        return error(res, `Minimum ride amount is Rs ${minAcceptAmount}`, 400);
    }

    const stops = Array.isArray(body.stops) ? body.stops : [];
    for (const stop of stops) {
        if (!stop || !stop.address || stop.latitude == null || stop.longitude == null) {
            return error(res, "Each stop must include address, latitude, and longitude", 400);
        }
    }

    const order_id = generateOrderId();
    const start_otp = generateRideOTP();
    const estimatedDurationMins =
        body.estimated_duration_mins != null && Number.isFinite(Number(body.estimated_duration_mins))
            ? parseInt(body.estimated_duration_mins, 10)
            : Math.max(15, Math.round(distanceInfo.distance_km * 1.1));

    const client = await db.pool.connect();
    try {
        await client.query("BEGIN");

        if (idempotencyKey) {
            const replayRide = await RideModel.findByPassengerIdempotencyKey(req.user.id, idempotencyKey, client);
            if (replayRide) {
                await client.query("COMMIT");
                const [existingStops, existingVertical] = await Promise.all([
                    StopModel.getStops(replayRide.id),
                    VerticalModel.getCityToCityDetails(replayRide.id)
                ]);
                return success(res, "Intercity booking already created for this request", {
                    ride: replayRide,
                    stops: existingStops,
                    vertical_details: existingVertical,
                    search_timer_seconds: searchTimerSeconds,
                    idempotent_replay: true
                }, 200);
            }
        }

        let sharedReservation = null;
        if (rideType === "shared") {
            sharedReservation = await IntercityModel.reserveSharedSeatsInTx(client, {
                originCityId: originCity.id,
                destinationCityId: destCity.id,
                travelDate,
                departureTimeWindow: departureWindow,
                vehicleTypeCode: vt.code,
                totalSeats: breakdown.total_seats_capacity,
                seatsRequested: breakdown.seats_requested
            });
        }

        const ride = await RideModel.createRide({
            order_id,
            service_type: "city_to_city",
            passenger_user_id: req.user.id,
            vehicle_type_code: vt.code,
            pickup_address: body.pickup_address || originCity.name,
            pickup_latitude: Number(body.pickup_latitude ?? originCity.latitude),
            pickup_longitude: Number(body.pickup_longitude ?? originCity.longitude),
            destination_address: body.destination_address || destCity.name,
            destination_latitude: Number(body.destination_latitude ?? destCity.latitude),
            destination_longitude: Number(body.destination_longitude ?? destCity.longitude),
            estimated_distance_km: distanceInfo.distance_km,
            estimated_duration_mins: estimatedDurationMins,
            passenger_proposed_fare: Number(proposedFare.toFixed(2)),
            ride_start_otp: start_otp,
            auto_accept_enabled: Boolean(body.auto_accept_enabled),
            scheduled_pickup_at: scheduledPickupAt,
            idempotency_key: idempotencyKey
        }, client);

        const insertedStops = stops.length > 0 ? await StopModel.addStops(ride.id, stops, client) : [];

        const verticalSpecifics = await VerticalModel.saveCityToCityDetails(ride.id, {
            ride_type: rideType,
            travel_date: travelDate,
            departure_time_window: departureWindow,
            vehicle_class: String(verticalInput.vehicle_class || vt.title || "Economy").slice(0, 30),
            seats_requested: breakdown.seats_requested,
            seats_total_available: sharedReservation ? sharedReservation.total_seats : breakdown.total_seats_capacity,
            price_per_seat: breakdown.price_per_seat,
            luggage_bags_count: parseInt(verticalInput.luggage_bags_count, 10) || 0,
            full_ac_requested: verticalInput.full_ac_requested !== false,
            toll_tax_included: breakdown.toll_included_in_fare,
            motorway_only: verticalInput.motorway_only !== false,
            notes_for_driver: verticalInput.notes_for_driver || null,
            origin_city_id: originCity.id,
            destination_city_id: destCity.id,
            corridor_id: corridor ? corridor.id : null,
            shared_pool_id: sharedReservation ? sharedReservation.pool_id : null,
            pricing_source: breakdown.pricing_source,
            estimated_fare_total: breakdown.estimated_fare_total,
            toll_mode: breakdown.toll_mode,
            toll_amount: breakdown.toll_amount,
            toll_included_in_fare: breakdown.toll_included_in_fare,
            fare_breakdown: breakdown,
            seats_reserved: sharedReservation ? breakdown.seats_requested : 0,
            seats_remaining: sharedReservation ? sharedReservation.remaining_seats : 0,
            seat_reservation_status: sharedReservation ? "reserved" : "none"
        }, client);

        await client.query("COMMIT");

        return success(res, "Intercity ride requested successfully.", {
            ride,
            stops: insertedStops,
            vertical_details: {
                ...verticalSpecifics,
                origin_city_name: originCity.name,
                destination_city_name: destCity.name
            },
            search_timer_seconds: searchTimerSeconds
        }, 201);
    } catch (err) {
        await client.query("ROLLBACK").catch(() => { });
        throw err;
    } finally {
        client.release();
    }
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

            const { searchTimerSeconds, minAcceptAmount } = await requireRideSettings();
            if (service_type === "cab") {
                return await createCabBooking({
                    req,
                    res,
                    body: req.body,
                    searchTimerSeconds,
                    minAcceptAmount
                });
            }
            if (service_type === "city_to_city") {
                return await createIntercityBooking({
                    req,
                    res,
                    body: req.body,
                    searchTimerSeconds,
                    minAcceptAmount
                });
            }

            if (!pickup_address || pickup_latitude == null || pickup_longitude == null) {
                return error(res, "Pickup address and GPS coordinates are required", 400);
            }
            const pickupCoords = validateLatLng(pickup_latitude, pickup_longitude, "pickup");
            let destCoords = { lat: null, lng: null };
            if (destination_latitude != null || destination_longitude != null) {
                destCoords = validateLatLng(destination_latitude, destination_longitude, "destination");
            }
            const normalizedStops = validateAndNormalizeStops(stops);

            if (!passenger_proposed_fare || !Number.isFinite(Number(passenger_proposed_fare)) || Number(passenger_proposed_fare) <= 0) {
                return error(res, "Valid passenger proposed fare is required", 400);
            }

            const cleanVehicleCode = normalizeVehicleCode(vehicle_type_code);
            if (!cleanVehicleCode) {
                return error(res, "vehicle_type_code is required", 400);
            }
            const vt = await identityDb.findVehicleTypeByCode(cleanVehicleCode);
            if (!vt || !vt.is_active) {
                return error(res, `Vehicle type "${cleanVehicleCode}" is unknown or inactive`, 400);
            }

            const verticalInput = vertical_data && typeof vertical_data === "object" ? vertical_data : {};
            const { paymentMethod, scheduledPickupAt, errorMessage } = parsePaymentMethodAndSchedule(req.body, verticalInput);
            if (errorMessage) {
                return error(res, errorMessage, 400);
            }

            if (minAcceptAmount > 0 && Number(passenger_proposed_fare) < minAcceptAmount) {
                return error(res, `Minimum ride amount is Rs ${minAcceptAmount}`, 400);
            }

            const order_id = generateOrderId();
            const start_otp = service_type === "parcel" ? generateParcelPIN() : generateRideOTP();
            const idempotencyKey = String(req.headers["idempotency-key"] || req.body?.idempotency_key || "").trim() || null;

            const client = await db.pool.connect();
            try {
                await client.query("BEGIN");

                if (idempotencyKey) {
                    const replayRide = await RideModel.findByPassengerIdempotencyKey(req.user.id, idempotencyKey, client);
                    if (replayRide) {
                        await client.query("COMMIT");
                        return success(res, "Ride already created for this request", {
                            ride: replayRide,
                            stops: await StopModel.getStops(replayRide.id),
                            vertical_details: null,
                            search_timer_seconds: searchTimerSeconds,
                            idempotent_replay: true
                        }, 200);
                    }
                }

                // 1. Create Core Ride
                const ride = await RideModel.createRide({
                    order_id,
                    service_type,
                    passenger_user_id: req.user.id,
                    vehicle_type_code: vt.code,
                    pickup_address,
                    pickup_latitude: pickupCoords.lat,
                    pickup_longitude: pickupCoords.lng,
                    destination_address,
                    destination_latitude: destCoords.lat,
                    destination_longitude: destCoords.lng,
                    estimated_distance_km: estimated_distance_km != null ? Number(estimated_distance_km) : null,
                    estimated_duration_mins: estimated_duration_mins != null ? parseInt(estimated_duration_mins, 10) : null,
                    passenger_proposed_fare: Number(passenger_proposed_fare),
                    ride_start_otp: start_otp,
                    auto_accept_enabled: Boolean(auto_accept_enabled),
                    scheduled_pickup_at: scheduledPickupAt,
                    idempotency_key: idempotencyKey,
                    payment_method: paymentMethod,
                    payment_status: "pending"
                }, client);

                // 2. Insert Stops (if any)
                let insertedStops = [];
                if (normalizedStops.length > 0) {
                    insertedStops = await StopModel.addStops(ride.id, normalizedStops, client);
                }

                // 3. Attach Vertical Specific Details
                let verticalSpecifics = null;
                if (service_type === "rental") {
                    verticalSpecifics = await VerticalModel.saveRentalBookingDetails(ride.id, verticalInput, client);
                } else if (service_type === "parcel") {
                    verticalSpecifics = await VerticalModel.saveParcelDetails(ride.id, {
                        ...verticalInput,
                        confirmation_pin: start_otp
                    }, client);
                } else if (service_type === "freight") {
                    verticalSpecifics = await VerticalModel.saveFreightDetails(ride.id, verticalInput, client);
                }

                await client.query("COMMIT");

                return success(res, "Ride requested successfully. Searching for nearby captains...", {
                    ride,
                    stops: insertedStops,
                    vertical_details: verticalSpecifics,
                    search_timer_seconds: searchTimerSeconds
                }, 201);
            } catch (txErr) {
                await client.query("ROLLBACK").catch(() => { });
                throw txErr;
            } finally {
                client.release();
            }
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
            if (ride.service_type === "cab") {
                verticalDetails = await CabModel.getCabBookingDetails(rideId);
            } else if (ride.service_type === "city_to_city") {
                verticalDetails = await VerticalModel.getCityToCityDetails(rideId);
            } else if (ride.service_type === "rental") {
                verticalDetails = await VerticalModel.getRentalBookingDetails(rideId);
            } else if (ride.service_type === "parcel") {
                verticalDetails = await VerticalModel.getParcelDetails(rideId);
            } else if (ride.service_type === "freight") {
                verticalDetails = await VerticalModel.getFreightDetails(rideId);
            }

            const [driverSummary, vehicleTypeInfo] = await Promise.all([
                ride.driver_user_id ? identityDb.getDriverSummary(ride.driver_user_id) : Promise.resolve(null),
                ride.vehicle_type_code ? identityDb.findVehicleTypeByCode(ride.vehicle_type_code).catch(() => null) : Promise.resolve(null)
            ]);

            return success(res, "Ride details retrieved", {
                ride: sanitizeRideForViewer(ride, userId),
                stops,
                vertical_details: verticalDetails,
                ...(ride.service_type === "cab" ? { cab_details: verticalDetails } : {}),
                vehicle_capacity: vehicleTypeInfo?.seating_capacity ?? null,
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

            const inFlightCount = await RideModel.countInFlightDriverRides(driverId);
            const subCheck = await paymentDb.checkDriverSubscriptionEligibility(driverId, { inFlightCount });
            if (subCheck.required && !subCheck.eligible) {
                return error(res, "Active driver subscription plan or remaining booking quota is required to access ride requests", 403);
            }

            const { vehicle_type_code, service_type, latitude, longitude } = req.query;
            if (!service_type || service_type === "city_to_city") {
                await IntercityModel.expireOverdueScheduledRides().catch(() => { });
            }

            let requests = await RideModel.listActiveRequestsForDriver({
                vehicle_type_code,
                service_type,
                searchTimerSeconds
            });

            if (requests.some((r) => r.service_type === "city_to_city" || r.service_type === "cab")) {
                const driverVehicle = await identityDb.findDriverActiveVehicle(driverId);
                const driverVehicleCode = driverVehicle && driverVehicle.vehicle_type_active
                    ? normalizeVehicleCode(driverVehicle.vehicle_type_code)
                    : null;
                requests = requests.filter((rideItem) => {
                    if (rideItem.service_type !== "city_to_city" && rideItem.service_type !== "cab") return true;
                    if (!driverVehicleCode) return false;
                    return normalizeVehicleCode(rideItem.vehicle_type_code) === driverVehicleCode;
                });
            }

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
                        if (rideItem.service_type === "city_to_city" && rideItem.scheduled_pickup_at) {
                            return true;
                        }
                        const pLat = Number(rideItem.pickup_latitude);
                        const pLng = Number(rideItem.pickup_longitude);
                        if (!Number.isFinite(pLat) || !Number.isFinite(pLng)) return false;
                        return haversineKm(driverLat, driverLng, pLat, pLng) <= driverSearchRadiusKm;
                    });
                }
            }

            requests = requests.map((item) => sanitizeRideForViewer(item, driverId));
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
            let settlementStatus = "pending";
            let settlementError = null;
            try {
                const settlementResult = await SettlementService.processRideCompletionSettlement(completed);
                commissionCharged = Number(settlementResult.commissionCharged || 0);
                loyaltyPointsAwarded = Number(settlementResult.loyaltyPointsAwarded || 0);
                settlementStatus = settlementResult.settlement?.status || (settlementResult.failed ? "retry_scheduled" : "succeeded");
                settlementError = settlementResult.settlement?.failure_reason || null;
            } catch (settleWrapErr) {
                settlementStatus = "failed";
                settlementError = settleWrapErr.message;
                console.warn(`Ride settlement tracking failed for ride ${rideId}:`, settleWrapErr.message);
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
                    commission_charged: commissionCharged,
                    settlement_status: settlementStatus
                }
            });

            return success(res, "Trip completed successfully. Ready to collect payment and rate passenger.", {
                ...safeRide,
                loyalty_points_awarded: loyaltyPointsAwarded,
                commission_charged: commissionCharged,
                settlement_status: settlementStatus,
                ...(settlementError ? { settlement_error: settlementError } : {})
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
            const intercityIds = history
                .filter((item) => item?.service_type === "city_to_city")
                .map((item) => item.id);
            const cabIds = history
                .filter((item) => item?.service_type === "cab")
                .map((item) => item.id);
            const [intercityMap, cabMap] = await Promise.all([
                intercityIds.length ? VerticalModel.getCityToCityDetailsByRideIds(intercityIds) : Promise.resolve({}),
                cabIds.length ? CabModel.getCabBookingDetailsByRideIds(cabIds) : Promise.resolve({})
            ]);
            const sanitizedHistory = history.map((item) => {
                const safeItem = sanitizeRideForViewer(item, req.user.id);
                if (item?.service_type === "city_to_city") {
                    return {
                        ...safeItem,
                        intercity_details: intercityMap[item.id] || null
                    };
                }
                if (item?.service_type === "cab") {
                    return {
                        ...safeItem,
                        cab_details: cabMap[item.id] || null
                    };
                }
                return safeItem;
            });
            const enrichedHistory = await identityDb.attachDriverSummaries(sanitizedHistory);

            return success(res, "Trip history retrieved", enrichedHistory);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = RideController;
