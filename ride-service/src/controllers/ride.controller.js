const db = require("../config/db");
const RideModel = require("../models/ride.model");
const StopModel = require("../models/stop.model");
const VerticalModel = require("../models/vertical.model");
const CabModel = require("../models/cab.model");
const IntercityModel = require("../models/intercity.model");
const ParcelModel = require("../models/parcel.model");
const RentalModel = require("../models/rental.model");
const FreightModel = require("../models/freight.model");
const ServiceModel = require("../models/service.model");
const { computeCabEstimateInternal } = require("./cab.controller");
const { computeParcelEstimateInternal } = require("./parcel.controller");
const { computeRentalEstimateInternal } = require("./rental.controller");
const { computeFreightEstimateInternal } = require("./freight.controller");
const { validateLatLng, validateAndNormalizeStops } = require("../services/cabPricing.service");
const {
    validateAndNormalizeParcelInput,
    resolveRequiredParcelWeightKg,
    checkVehicleEligibilityForParcel,
    isValidCloudinaryPodUrl
} = require("../services/parcelPricing.service");
const {
    validateAndNormalizeFreightInput,
    isDriverVehicleEligibleForFreight,
    checkVehicleEligibilityForFreight,
    isValidCloudinaryFreightUrl
} = require("../services/freightPricing.service");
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

async function createParcelBooking({ req, res, body, searchTimerSeconds, minAcceptAmount }) {
    if (req.user?.primary_role !== "passenger") {
        return error(res, "Access restricted to passengers", 403);
    }

    const parcelSettings = await ParcelModel.getSettings();
    if (parcelSettings.service_enabled === false) {
        return error(res, "Parcel service is currently disabled", 400);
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

    const normalizedParcel = validateAndNormalizeParcelInput({
        verticalInput,
        paymentMethod,
        parcelSettings
    });

    const estimate = await computeParcelEstimateInternal({
        vehicleTypeCode: body.vehicle_type_code,
        pickupLat: body.pickup_latitude,
        pickupLng: body.pickup_longitude,
        destLat: body.destination_latitude,
        destLng: body.destination_longitude,
        stops: body.stops || [],
        estimatedDistanceKm: body.estimated_distance_km,
        estimatedDurationMins: body.estimated_duration_mins,
        weightTier: normalizedParcel.weight_tier,
        weightKg: normalizedParcel.weight_kg,
        deliveryMode: normalizedParcel.delivery_mode,
        isFragile: normalizedParcel.is_fragile,
        declaredValue: normalizedParcel.declared_value,
        insuranceRequested: normalizedParcel.insurance_requested,
        receiverPays: normalizedParcel.receiver_pays,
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
            `Proposed fare cannot be below minimum allowed Parcel fare (Rs ${estimate.breakdown.min_allowed_bid_fare})`,
            400
        );
    }

    const idempotencyKey = String(req.headers["idempotency-key"] || body.idempotency_key || "").trim() || null;
    const order_id = generateOrderId();
    const pickupOtp = generateRideOTP();
    let deliveryPin = generateParcelPIN();
    if (deliveryPin === pickupOtp) {
        deliveryPin = generateParcelPIN();
    }

    const effectiveAutoAccept = parcelSettings.bidding_enabled === false
        ? true
        : Boolean(body.auto_accept_enabled);
    const effectiveProposedFare = parcelSettings.bidding_enabled === false && estimate.breakdown
        ? Number(estimate.breakdown.recommended_fare)
        : Number(proposedFare.toFixed(2));

    const client = await db.pool.connect();
    try {
        await client.query("BEGIN");

        if (idempotencyKey) {
            const replayRide = await RideModel.findByPassengerIdempotencyKey(req.user.id, idempotencyKey, client);
            if (replayRide) {
                await client.query("COMMIT");
                const [existingStops, existingParcelDetails] = await Promise.all([
                    StopModel.getStops(replayRide.id),
                    ParcelModel.getParcelDetails(replayRide.id)
                ]);
                return success(res, "Parcel booking already created for this request", {
                    ride: replayRide,
                    stops: existingStops,
                    parcel_details: existingParcelDetails,
                    vertical_details: existingParcelDetails,
                    recommended_fare: existingParcelDetails ? existingParcelDetails.recommended_fare : null,
                    search_timer_seconds: parcelSettings.search_timer_seconds || searchTimerSeconds,
                    idempotent_replay: true
                }, 200);
            }
        }

        const ride = await RideModel.createRide({
            order_id,
            service_type: "parcel",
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
            passenger_proposed_fare: effectiveProposedFare,
            surge_multiplier: 1.0,
            ride_start_otp: pickupOtp,
            auto_accept_enabled: effectiveAutoAccept,
            zone_id: estimate.zone ? estimate.zone.id : null,
            scheduled_pickup_at: scheduledPickupAt,
            idempotency_key: idempotencyKey,
            payment_method: paymentMethod,
            payment_status: "pending"
        }, client);

        const insertedStops = estimate.routeInfo.stops.length > 0
            ? await StopModel.addStops(ride.id, estimate.routeInfo.stops, client)
            : [];

        const parcelDetails = await ParcelModel.saveParcelBookingDetails(ride.id, {
            ...normalizedParcel,
            confirmation_pin: deliveryPin,
            zone_id: estimate.zone ? estimate.zone.id : null,
            zone_name: estimate.zone ? estimate.zone.name : null,
            pricing_source: estimate.breakdown ? estimate.breakdown.pricing_source : "vehicle_default",
            recommended_fare: estimate.breakdown ? estimate.breakdown.recommended_fare : null,
            min_allowed_fare: estimate.breakdown ? estimate.breakdown.min_allowed_bid_fare : null,
            fare_breakdown: estimate.breakdown || null,
            cod_amount: normalizedParcel.receiver_pays ? effectiveProposedFare : 0,
            pickup_otp_required: Boolean(parcelSettings.pickup_otp_required),
            delivery_otp_required: Boolean(parcelSettings.delivery_otp_required),
            pod_required: Boolean(parcelSettings.pod_photo_required),
            max_delivery_attempts: Number(parcelSettings.max_delivery_attempts || 2)
        }, client);

        await client.query("COMMIT");
        return success(res, "Parcel booking requested successfully. Searching for nearby couriers...", {
            ride,
            stops: insertedStops,
            parcel_details: parcelDetails,
            vertical_details: parcelDetails,
            recommended_fare: parcelDetails ? parcelDetails.recommended_fare : null,
            search_timer_seconds: parcelSettings.search_timer_seconds || searchTimerSeconds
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

async function createParcelBooking({ req, res, body, searchTimerSeconds, minAcceptAmount }) {
    if (req.user?.primary_role !== "passenger") {
        return error(res, "Access restricted to passengers", 403);
    }

    const parcelSettings = await ParcelModel.getSettings();
    if (parcelSettings.service_enabled === false) {
        return error(res, "Parcel service is currently disabled", 400);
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

    const normalizedParcel = validateAndNormalizeParcelInput({
        verticalInput,
        paymentMethod,
        parcelSettings
    });

    const estimate = await computeParcelEstimateInternal({
        vehicleTypeCode: body.vehicle_type_code,
        pickupLat: body.pickup_latitude,
        pickupLng: body.pickup_longitude,
        destLat: body.destination_latitude,
        destLng: body.destination_longitude,
        stops: body.stops || [],
        estimatedDistanceKm: body.estimated_distance_km,
        estimatedDurationMins: body.estimated_duration_mins,
        weightTier: normalizedParcel.weight_tier,
        weightKg: normalizedParcel.weight_kg,
        deliveryMode: normalizedParcel.delivery_mode,
        isFragile: normalizedParcel.is_fragile,
        declaredValue: normalizedParcel.declared_value,
        insuranceRequested: normalizedParcel.insurance_requested,
        receiverPays: normalizedParcel.receiver_pays,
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
            `Proposed fare cannot be below minimum allowed Parcel fare (Rs ${estimate.breakdown.min_allowed_bid_fare})`,
            400
        );
    }

    const idempotencyKey = String(req.headers["idempotency-key"] || body.idempotency_key || "").trim() || null;
    const order_id = generateOrderId();
    const pickupOtp = generateRideOTP();
    let deliveryPin = generateParcelPIN();
    if (deliveryPin === pickupOtp) {
        deliveryPin = generateParcelPIN();
    }

    const effectiveAutoAccept = parcelSettings.bidding_enabled === false
        ? true
        : Boolean(body.auto_accept_enabled);
    const effectiveProposedFare = parcelSettings.bidding_enabled === false && estimate.breakdown
        ? Number(estimate.breakdown.recommended_fare)
        : Number(proposedFare.toFixed(2));

    const client = await db.pool.connect();
    try {
        await client.query("BEGIN");

        if (idempotencyKey) {
            const replayRide = await RideModel.findByPassengerIdempotencyKey(req.user.id, idempotencyKey, client);
            if (replayRide) {
                await client.query("COMMIT");
                const [existingStops, existingParcelDetails] = await Promise.all([
                    StopModel.getStops(replayRide.id),
                    ParcelModel.getParcelDetails(replayRide.id)
                ]);
                return success(res, "Parcel booking already created for this request", {
                    ride: replayRide,
                    stops: existingStops,
                    parcel_details: existingParcelDetails,
                    vertical_details: existingParcelDetails,
                    recommended_fare: existingParcelDetails ? existingParcelDetails.recommended_fare : null,
                    search_timer_seconds: parcelSettings.search_timer_seconds || searchTimerSeconds,
                    idempotent_replay: true
                }, 200);
            }
        }

        const ride = await RideModel.createRide({
            order_id,
            service_type: "parcel",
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
            passenger_proposed_fare: effectiveProposedFare,
            surge_multiplier: 1.0,
            ride_start_otp: pickupOtp,
            auto_accept_enabled: effectiveAutoAccept,
            zone_id: estimate.zone ? estimate.zone.id : null,
            scheduled_pickup_at: scheduledPickupAt,
            idempotency_key: idempotencyKey,
            payment_method: paymentMethod,
            payment_status: "pending"
        }, client);

        const insertedStops = estimate.routeInfo.stops.length > 0
            ? await StopModel.addStops(ride.id, estimate.routeInfo.stops, client)
            : [];

        const parcelDetails = await ParcelModel.saveParcelBookingDetails(ride.id, {
            ...normalizedParcel,
            confirmation_pin: deliveryPin,
            zone_id: estimate.zone ? estimate.zone.id : null,
            zone_name: estimate.zone ? estimate.zone.name : null,
            pricing_source: estimate.breakdown ? estimate.breakdown.pricing_source : "vehicle_default",
            recommended_fare: estimate.breakdown ? estimate.breakdown.recommended_fare : null,
            min_allowed_fare: estimate.breakdown ? estimate.breakdown.min_allowed_bid_fare : null,
            fare_breakdown: estimate.breakdown || null,
            cod_amount: normalizedParcel.receiver_pays ? effectiveProposedFare : 0,
            pickup_otp_required: Boolean(parcelSettings.pickup_otp_required),
            delivery_otp_required: Boolean(parcelSettings.delivery_otp_required),
            pod_required: Boolean(parcelSettings.pod_photo_required),
            max_delivery_attempts: Number(parcelSettings.max_delivery_attempts || 2)
        }, client);

        await client.query("COMMIT");
        return success(res, "Parcel booking requested successfully. Searching for nearby couriers...", {
            ride,
            stops: insertedStops,
            parcel_details: parcelDetails,
            vertical_details: parcelDetails,
            recommended_fare: parcelDetails ? parcelDetails.recommended_fare : null,
            search_timer_seconds: parcelSettings.search_timer_seconds || searchTimerSeconds
        }, 201);
    } catch (err) {
        await client.query("ROLLBACK").catch(() => { });
        throw err;
    } finally {
        client.release();
    }
}

async function createRentalBooking({ req, res, body, searchTimerSeconds, minAcceptAmount }) {
    if (req.user?.primary_role !== "passenger") {
        return error(res, "Access restricted to passengers", 403);
    }

    const rentalSettings = await RentalModel.getSettings();
    if (rentalSettings.service_enabled === false) {
        return error(res, "Rental service is currently disabled", 400);
    }

    if (!body.pickup_address || body.pickup_latitude == null || body.pickup_longitude == null) {
        return error(res, "Pickup address and GPS coordinates are required", 400);
    }

    const verticalInput = body.vertical_data && typeof body.vertical_data === "object" ? body.vertical_data : {};
    const { paymentMethod, scheduledPickupAt, errorMessage } = parsePaymentMethodAndSchedule(body, verticalInput);
    if (errorMessage) {
        return error(res, errorMessage, 400);
    }

    const estimate = await computeRentalEstimateInternal({
        packageId: verticalInput.package_id ?? body.package_id,
        vehicleTypeCode: body.vehicle_type_code,
        bookedHours: verticalInput.booked_hours ?? body.booked_hours,
        withDriver: verticalInput.with_driver ?? body.with_driver,
        pickupLat: body.pickup_latitude,
        pickupLng: body.pickup_longitude,
        destLat: body.destination_latitude,
        destLng: body.destination_longitude,
        destinationAddress: body.destination_address,
        stops: body.stops || [],
        scheduledPickupAt
    });

    const hasProposed =
        body.passenger_proposed_fare !== undefined
        && body.passenger_proposed_fare !== null
        && body.passenger_proposed_fare !== "";
    const proposedFare = hasProposed
        ? Number(body.passenger_proposed_fare)
        : Number(estimate.breakdown.recommended_fare);

    if (!Number.isFinite(proposedFare) || proposedFare <= 0) {
        return error(res, "Valid passenger proposed fare is required", 400);
    }
    if (minAcceptAmount > 0 && proposedFare < minAcceptAmount) {
        return error(res, `Minimum ride amount is Rs ${minAcceptAmount}`, 400);
    }
    if (
        rentalSettings.bidding_enabled !== false
        && estimate.breakdown.min_allowed_bid_fare > 0
        && proposedFare < estimate.breakdown.min_allowed_bid_fare
    ) {
        return error(
            res,
            `Proposed fare cannot be below minimum allowed Rental fare (Rs ${estimate.breakdown.min_allowed_bid_fare})`,
            400
        );
    }

    const effectiveAutoAccept = rentalSettings.bidding_enabled === false
        ? true
        : Boolean(body.auto_accept_enabled);
    const effectiveProposedFare = rentalSettings.bidding_enabled === false
        ? Number(estimate.breakdown.recommended_fare)
        : Number(proposedFare.toFixed(2));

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
                const [existingStops, existingRentalDetails] = await Promise.all([
                    StopModel.getStops(replayRide.id),
                    RentalModel.getRentalDetails(replayRide.id)
                ]);
                return success(res, "Rental booking already created for this request", {
                    ride: replayRide,
                    stops: existingStops,
                    rental_details: existingRentalDetails,
                    vertical_details: existingRentalDetails,
                    recommended_fare: existingRentalDetails ? existingRentalDetails.recommended_fare : null,
                    search_timer_seconds: rentalSettings.search_timer_seconds || searchTimerSeconds,
                    idempotent_replay: true
                }, 200);
            }
        }

        const ride = await RideModel.createRide({
            order_id,
            service_type: "rental",
            passenger_user_id: req.user.id,
            vehicle_type_code: estimate.vt.code,
            pickup_address: String(body.pickup_address).trim(),
            pickup_latitude: estimate.routeInfo.pickup.lat,
            pickup_longitude: estimate.routeInfo.pickup.lng,
            destination_address: body.destination_address ? String(body.destination_address).trim() : null,
            destination_latitude: estimate.routeInfo.destination.lat,
            destination_longitude: estimate.routeInfo.destination.lng,
            estimated_distance_km: estimate.pkg.included_distance_km,
            estimated_duration_mins: Number(estimate.normalizedInput.booked_hours) * 60,
            passenger_proposed_fare: effectiveProposedFare,
            surge_multiplier: 1.0,
            ride_start_otp: start_otp,
            auto_accept_enabled: effectiveAutoAccept,
            zone_id: null,
            scheduled_pickup_at: scheduledPickupAt,
            idempotency_key: idempotencyKey,
            payment_method: paymentMethod,
            payment_status: "pending"
        }, client);

        const insertedStops = estimate.routeInfo.stops.length > 0
            ? await StopModel.addStops(ride.id, estimate.routeInfo.stops, client)
            : [];

        const rentalDetails = await RentalModel.saveRentalBookingDetails(ride.id, {
            package_id: estimate.pkg.id,
            package_title: estimate.pkg.title,
            with_driver: estimate.normalizedInput.with_driver,
            booked_hours: estimate.normalizedInput.booked_hours,
            base_fare: estimate.pkg.base_fare,
            included_hours: estimate.pkg.included_hours,
            included_distance_km: estimate.pkg.included_distance_km,
            extra_km_fare: estimate.pkg.extra_km_fare,
            extra_hour_fare: estimate.pkg.extra_hour_fare,
            recommended_fare: estimate.breakdown.recommended_fare,
            min_allowed_fare: estimate.breakdown.min_allowed_bid_fare,
            fare_breakdown: estimate.breakdown
        }, client);

        await client.query("COMMIT");
        return success(res, "Rental booking requested successfully. Searching for nearby captains...", {
            ride,
            stops: insertedStops,
            rental_details: rentalDetails,
            vertical_details: rentalDetails,
            recommended_fare: rentalDetails ? rentalDetails.recommended_fare : null,
            search_timer_seconds: rentalSettings.search_timer_seconds || searchTimerSeconds
        }, 201);
    } catch (err) {
        await client.query("ROLLBACK").catch(() => { });
        throw err;
    } finally {
        client.release();
    }
}

async function createFreightBooking({ req, res, body, searchTimerSeconds, minAcceptAmount }) {
    if (req.user?.primary_role !== "passenger") {
        return error(res, "Access restricted to passengers", 403);
    }

    await FreightModel.ensureTables();
    const freightSettings = await FreightModel.getSettings();
    if (freightSettings.service_enabled === false) {
        return error(res, "Freight service is currently disabled", 400);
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

    const normalizedFreight = validateAndNormalizeFreightInput({
        verticalInput,
        vehicleTypeCode: body.vehicle_type_code,
        paymentMethod,
        scheduledPickupAt,
        freightSettings
    });

    const estimate = await computeFreightEstimateInternal({
        vehicleTypeCode: normalizedFreight.vehicle_type_code,
        vehicleCategory: normalizedFreight.vehicle_category,
        pickupLat: body.pickup_latitude,
        pickupLng: body.pickup_longitude,
        destLat: body.destination_latitude,
        destLng: body.destination_longitude,
        stops: body.stops || [],
        estimatedDistanceKm: body.estimated_distance_km,
        estimatedDurationMins: body.estimated_duration_mins,
        loadersCount: normalizedFreight.loaders_count,
        closedBodyRequired: normalizedFreight.closed_body_required,
        passengerAssistRide: normalizedFreight.passenger_assist_ride,
        weightKg: normalizedFreight.weight_kg,
        dimensionsCm: normalizedFreight.dimensions_cm,
        isFragile: normalizedFreight.is_fragile,
        declaredValue: normalizedFreight.declared_value,
        insuranceRequested: normalizedFreight.insurance_requested,
        receiverPays: normalizedFreight.receiver_pays,
        requireRule: false
    });

    const fixedOnlyMode = freightSettings.bidding_enabled === false;
    const hasProposed =
        body.passenger_proposed_fare !== undefined
        && body.passenger_proposed_fare !== null
        && body.passenger_proposed_fare !== "";

    let proposedFare = NaN;
    if (fixedOnlyMode) {
        if (!estimate.breakdown) {
            return error(res, "Freight vehicle pricing rule is required when fixed pricing is active", 400);
        }
        proposedFare = Number(estimate.breakdown.recommended_fare);
    } else {
        proposedFare = hasProposed
            ? Number(body.passenger_proposed_fare)
            : (estimate.breakdown ? Number(estimate.breakdown.recommended_fare) : NaN);
    }

    if (!Number.isFinite(proposedFare) || proposedFare <= 0) {
        return error(res, "Valid passenger proposed fare is required", 400);
    }
    if (minAcceptAmount > 0 && proposedFare < minAcceptAmount) {
        return error(res, `Minimum ride amount is Rs ${minAcceptAmount}`, 400);
    }
    if (
        !fixedOnlyMode
        && estimate.breakdown
        && estimate.breakdown.min_allowed_bid_fare > 0
        && proposedFare < estimate.breakdown.min_allowed_bid_fare
    ) {
        return error(
            res,
            `Proposed fare cannot be below minimum allowed Freight fare (Rs ${estimate.breakdown.min_allowed_bid_fare})`,
            400
        );
    }

    const idempotencyKey = String(req.headers["idempotency-key"] || body.idempotency_key || "").trim() || null;
    const order_id = generateOrderId();
    const start_otp = generateRideOTP();
    const confirmationPin = generateParcelPIN();
    const effectiveAutoAccept = fixedOnlyMode || Boolean(freightSettings.fixed_price_auto_accept) || Boolean(body.auto_accept_enabled);

    const client = await db.pool.connect();
    try {
        await client.query("BEGIN");

        if (idempotencyKey) {
            const replayRide = await RideModel.findByPassengerIdempotencyKey(req.user.id, idempotencyKey, client);
            if (replayRide) {
                const [replayStops, replayFreight] = await Promise.all([
                    StopModel.getStops(replayRide.id),
                    FreightModel.getFreightDetails(replayRide.id, client)
                ]);
                await client.query("COMMIT");
                return success(res, "Freight booking already created for this request", {
                    ride: replayRide,
                    stops: replayStops,
                    freight_details: replayFreight,
                    vertical_details: replayFreight,
                    recommended_fare: replayFreight ? replayFreight.recommended_fare : null,
                    search_timer_seconds: freightSettings.search_timer_seconds || searchTimerSeconds,
                    idempotent_replay: true
                }, 200);
            }
        }

        const ride = await RideModel.createRide({
            order_id,
            service_type: "freight",
            passenger_user_id: req.user.id,
            vehicle_type_code: normalizedFreight.vehicle_type_code,
            pickup_address: String(body.pickup_address).trim(),
            pickup_latitude: estimate.routeInfo.pickup.lat,
            pickup_longitude: estimate.routeInfo.pickup.lng,
            destination_address: String(body.destination_address).trim(),
            destination_latitude: estimate.routeInfo.destination.lat,
            destination_longitude: estimate.routeInfo.destination.lng,
            estimated_distance_km: estimate.routeInfo.distance_km,
            estimated_duration_mins: estimate.routeInfo.duration_mins,
            passenger_proposed_fare: Number(proposedFare.toFixed(2)),
            surge_multiplier: Number(estimate.zone?.surge_multiplier || 1.0),
            ride_start_otp: start_otp,
            auto_accept_enabled: effectiveAutoAccept,
            zone_id: estimate.zone?.id || null,
            scheduled_pickup_at: scheduledPickupAt,
            idempotency_key: idempotencyKey,
            payment_method: paymentMethod,
            payment_status: "pending"
        }, client);

        let insertedStops = [];
        if (estimate.routeInfo.stops.length > 0) {
            insertedStops = await StopModel.addStops(ride.id, estimate.routeInfo.stops, client);
        }

        const bd = estimate.breakdown;
        const freightDetails = await FreightModel.saveFreightBookingDetails(ride.id, {
            ...normalizedFreight,
            vehicle_base_charge: bd ? bd.vehicle_base_charge : Number(proposedFare.toFixed(2)),
            loaders_charge: bd ? bd.loaders_charge : Number((normalizedFreight.loaders_count * Number(freightSettings.loader_rate_per_person || 500)).toFixed(2)),
            cod_amount: normalizedFreight.receiver_pays ? Number(proposedFare.toFixed(2)) : 0,
            zone_id: estimate.zone?.id || null,
            zone_name: estimate.zone?.name || null,
            pricing_source: bd ? bd.pricing_source : "passenger_proposed",
            recommended_fare: bd ? bd.recommended_fare : Number(proposedFare.toFixed(2)),
            min_allowed_fare: bd ? bd.min_allowed_bid_fare : null,
            extra_stops_charge: bd ? bd.extra_stops_charge : 0,
            closed_body_surcharge: bd ? bd.closed_body_surcharge : 0,
            passenger_assist_charge: bd ? bd.passenger_assist_charge : 0,
            waiting_charge_per_min: bd ? bd.waiting_charge_per_min : Number(freightSettings.waiting_charge_per_min || 0),
            fare_breakdown: bd || {},
            pickup_otp_required: Boolean(freightSettings.pickup_otp_required),
            pickup_photo_required: Boolean(freightSettings.pickup_photo_required),
            delivery_otp_required: freightSettings.delivery_otp_required !== false,
            confirmation_pin: confirmationPin,
            pod_photo_required: Boolean(freightSettings.pod_photo_required),
            max_delivery_attempts: Number(freightSettings.max_delivery_attempts || 2)
        }, client);

        await client.query("COMMIT");
        return success(res, "Freight booking requested successfully. Searching for nearby captains...", {
            ride,
            stops: insertedStops,
            freight_details: freightDetails,
            vertical_details: freightDetails,
            recommended_fare: freightDetails ? freightDetails.recommended_fare : null,
            search_timer_seconds: freightSettings.search_timer_seconds || searchTimerSeconds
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
            if (service_type === "parcel") {
                return await createParcelBooking({
                    req,
                    res,
                    body: req.body,
                    searchTimerSeconds,
                    minAcceptAmount
                });
            }
            if (service_type === "rental") {
                return await createRentalBooking({
                    req,
                    res,
                    body: req.body,
                    searchTimerSeconds,
                    minAcceptAmount
                });
            }
            if (service_type === "freight") {
                return await createFreightBooking({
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
                verticalDetails = await RentalModel.getRentalDetails(rideId);
            } else if (ride.service_type === "parcel") {
                const rawParcel = await ParcelModel.getParcelDetails(rideId);
                verticalDetails = ParcelModel.sanitizeParcelDetailsForViewer(rawParcel, {
                    isPassenger,
                    isAssignedDriver
                });
            } else if (ride.service_type === "freight") {
                const rawFreight = await FreightModel.getFreightDetails(rideId);
                verticalDetails = FreightModel.sanitizeFreightDetailsForViewer(rawFreight, {
                    isPassenger,
                    isAssignedDriver
                });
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
                ...(ride.service_type === "parcel" ? { parcel_details: verticalDetails } : {}),
                ...(ride.service_type === "rental" ? { rental_details: verticalDetails } : {}),
                ...(ride.service_type === "freight" ? { freight_details: verticalDetails } : {}),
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
            let skipFreeScheduledRentalFee = false;
            if (ride.service_type === "rental" && ride.scheduled_pickup_at) {
                try {
                    const rSettings = await RentalModel.getSettings();
                    const msUntilPickup = new Date(ride.scheduled_pickup_at).getTime() - Date.now();
                    if (msUntilPickup >= Number(rSettings.cancellation_free_window_mins || 0) * 60000) {
                        skipFreeScheduledRentalFee = true;
                    }
                } catch { /* fallback cleanly */ }
            }
            if (!skipFreeScheduledRentalFee && ["accepted", "arrived"].includes(cancelledResult.previous_status) && paymentDb.pool) {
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

            if (requests.some((r) => ["city_to_city", "cab", "parcel", "rental", "freight"].includes(r.service_type))) {
                const driverVehicle = await identityDb.findDriverActiveVehicle(driverId);
                const driverVehicleCode = driverVehicle && driverVehicle.vehicle_type_active
                    ? normalizeVehicleCode(driverVehicle.vehicle_type_code)
                    : null;
                const parcelRequestsExist = requests.some((r) => r.service_type === "parcel");
                const rentalRequestsExist = requests.some((r) => r.service_type === "rental");
                const freightRequestsExist = requests.some((r) => r.service_type === "freight");
                const [parcelSettings, driverParcelFare, rentalSettings, freightSettings, driverFreightFare] = await Promise.all([
                    parcelRequestsExist ? ParcelModel.getSettings() : Promise.resolve(null),
                    parcelRequestsExist && driverVehicleCode ? ParcelModel.findAnyVehicleFare(driverVehicleCode) : Promise.resolve(null),
                    rentalRequestsExist ? RentalModel.getSettings() : Promise.resolve(null),
                    freightRequestsExist ? FreightModel.getSettings() : Promise.resolve(null),
                    freightRequestsExist && driverVehicleCode ? FreightModel.findAnyVehicleFare(driverVehicleCode) : Promise.resolve(null)
                ]);

                requests = requests.filter((rideItem) => {
                    if (!["city_to_city", "cab", "parcel", "rental", "freight"].includes(rideItem.service_type)) return true;
                    if (!driverVehicleCode) return false;
                    if (rideItem.service_type === "freight") {
                        if (freightSettings && freightSettings.service_enabled === false) return false;
                        const fd = rideItem.freight_details;
                        const matches = isDriverVehicleEligibleForFreight({
                            driverVehicleCode,
                            requestedVehicleCode: rideItem.vehicle_type_code,
                            requestedCategory: fd?.vehicle_category
                        });
                        if (!matches) return false;
                        const elig = checkVehicleEligibilityForFreight({
                            vehicleType: {
                                code: driverVehicle.vehicle_type_code,
                                max_weight_kg: driverVehicle.max_weight_kg,
                                is_active: driverVehicle.vehicle_type_active
                            },
                            vehicleCategoryEnum: fd?.vehicle_category || driverVehicleCode,
                            vehicleTypeCode: driverVehicleCode,
                            freightSettings,
                            freightVehicleFare: driverFreightFare,
                            weightKg: fd?.weight_kg != null ? Number(fd.weight_kg) : null
                        });
                        return elig.eligible;
                    }
                    if (normalizeVehicleCode(rideItem.vehicle_type_code) !== driverVehicleCode) return false;
                    if (rideItem.service_type === "rental") {
                        if (rentalSettings && rentalSettings.service_enabled === false) return false;
                        const allowedRental = Array.isArray(rentalSettings?.allowed_vehicle_codes)
                            ? rentalSettings.allowed_vehicle_codes.map(normalizeVehicleCode).filter(Boolean)
                            : [];
                        if (allowedRental.length > 0 && !allowedRental.includes(driverVehicleCode)) return false;
                        return true;
                    }
                    if (rideItem.service_type === "parcel") {
                        if (parcelSettings && parcelSettings.service_enabled === false) return false;
                        const pd = rideItem.parcel_details;
                        let requiredCapacityKg = 0;
                        if (pd) {
                            try {
                                requiredCapacityKg = resolveRequiredParcelWeightKg({
                                    weightTierCode: pd.weight_tier,
                                    weightKg: pd.weight_kg,
                                    parcelSettings
                                }).requiredCapacityKg;
                            } catch {
                                return false;
                            }
                        }
                        const elig = checkVehicleEligibilityForParcel({
                            vehicleType: {
                                code: driverVehicle.vehicle_type_code,
                                max_weight_kg: driverVehicle.max_weight_kg,
                                is_active: driverVehicle.vehicle_type_active
                            },
                            parcelSettings,
                            parcelVehicleFare: driverParcelFare,
                            requiredCapacityKg
                        });
                        return elig.eligible;
                    }
                    return true;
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

            requests = requests.map((item) => {
                const safeItem = sanitizeRideForViewer(item, driverId);
                if (safeItem?.service_type === "parcel" && safeItem.parcel_details) {
                    return {
                        ...safeItem,
                        parcel_details: ParcelModel.sanitizeParcelDetailsForViewer(safeItem.parcel_details, {
                            isPassenger: false,
                            isAssignedDriver: false
                        })
                    };
                }
                if (safeItem?.service_type === "freight" && safeItem.freight_details) {
                    return {
                        ...safeItem,
                        freight_details: FreightModel.sanitizeFreightDetailsForViewer(safeItem.freight_details, {
                            isPassenger: false,
                            isAssignedDriver: false
                        })
                    };
                }
                return safeItem;
            });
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

            const existingRide = await RideModel.findById(rideId);
            if (!existingRide) {
                return error(res, "Ride not found", 404);
            }

            const { otp } = req.body || {};
            const driverUserId = normalizeUuid(req.user.id);

            if (existingRide.service_type === "parcel") {
                const parcelStart = await ParcelModel.startParcelTrip(rideId, driverUserId, otp);
                const safeRide = sanitizeRideForViewer(parcelStart.ride, driverUserId);
                const safeParcel = ParcelModel.sanitizeParcelDetailsForViewer(parcelStart.parcel, {
                    isPassenger: false,
                    isAssignedDriver: true
                });

                notifyRideLifecycle({
                    eventType: "ride_started",
                    rideId,
                    passengerUserId: parcelStart.ride.passenger_user_id,
                    driverUserId,
                    payload: { ride: safeRide, parcel_details: safeParcel }
                });

                return success(res, "Parcel picked up and delivery trip started.", {
                    ...safeRide,
                    parcel_details: safeParcel
                });
            }

            if (existingRide.service_type === "freight") {
                const { pickup_photo_url } = req.body || {};
                if (pickup_photo_url !== undefined && pickup_photo_url !== null && String(pickup_photo_url).trim() !== "") {
                    if (!isValidCloudinaryFreightUrl(String(pickup_photo_url).trim())) {
                        return error(res, "pickup_photo_url must be a valid HTTPS Cloudinary image URL", 400);
                    }
                }
                const freightStart = await FreightModel.startFreightTrip(rideId, driverUserId, {
                    otp,
                    pickup_photo_url: pickup_photo_url ? String(pickup_photo_url).trim() : null
                });
                const safeRide = sanitizeRideForViewer(freightStart.ride, driverUserId);
                const safeFreight = FreightModel.sanitizeFreightDetailsForViewer(freightStart.freight, {
                    isPassenger: false,
                    isAssignedDriver: true
                });

                notifyRideLifecycle({
                    eventType: "ride_started",
                    rideId,
                    passengerUserId: freightStart.ride.passenger_user_id,
                    driverUserId,
                    payload: { ride: safeRide, freight_details: safeFreight }
                });

                return success(res, "Freight cargo loaded and trip started.", {
                    ...safeRide,
                    freight_details: safeFreight
                });
            }

            if (!otp || !String(otp).trim()) {
                return error(res, "Ride OTP or Parcel PIN is required to start trip", 400);
            }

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
            return error(res, err.message, err.statusCode || 400);
        }
    },

    // POST /api/v1/rides/:id/complete (Captain completes trip at destination)
    async driverComplete(req, res) {
        try {
            const rideId = normalizeUuid(req.params.id);
            if (!isValidUuid(rideId)) {
                return error(res, "Valid ride ID UUID is required", 400);
            }

            const existingRide = await RideModel.findById(rideId);
            if (!existingRide) {
                return error(res, "Ride not found", 404);
            }

            const { actual_distance_km, actual_duration_mins } = req.body || {};
            const driverUserId = normalizeUuid(req.user.id);

            let completed = null;
            let completedParcelDetails = null;
            let completedRentalDetails = null;
            let completedFreightDetails = null;
            if (existingRide.service_type === "parcel") {
                const {
                    delivery_otp,
                    otp,
                    proof_of_delivery_photo,
                    recipient_confirmed_name,
                    recipient_relationship,
                    delivery_notes,
                    pod_latitude,
                    pod_longitude,
                    cod_collected,
                    cod_collected_amount
                } = req.body || {};

                if (proof_of_delivery_photo !== undefined && proof_of_delivery_photo !== null && String(proof_of_delivery_photo).trim() !== "") {
                    if (!isValidCloudinaryPodUrl(String(proof_of_delivery_photo).trim())) {
                        return error(res, "proof_of_delivery_photo must be a valid HTTPS Cloudinary image URL", 400);
                    }
                }

                const parcelResult = await ParcelModel.completeParcelDelivery(rideId, driverUserId, {
                    delivery_otp: delivery_otp !== undefined ? delivery_otp : otp,
                    proof_of_delivery_photo,
                    recipient_confirmed_name,
                    recipient_relationship,
                    delivery_notes,
                    pod_latitude,
                    pod_longitude,
                    cod_collected,
                    cod_collected_amount,
                    actual_distance_km,
                    actual_duration_mins
                });
                if (!parcelResult) {
                    return error(res, "Cannot complete Parcel delivery. Check trip status.", 400);
                }
                completed = parcelResult.ride;
                completedParcelDetails = ParcelModel.sanitizeParcelDetailsForViewer(parcelResult.parcel, {
                    isPassenger: false,
                    isAssignedDriver: true
                });
            } else if (existingRide.service_type === "rental") {
                const rentalResult = await RentalModel.completeRentalTrip(rideId, driverUserId, {
                    actual_distance_km,
                    actual_duration_mins
                });
                if (!rentalResult) {
                    return error(res, "Cannot complete Rental trip. Check trip status.", 400);
                }
                completed = rentalResult.ride;
                completedRentalDetails = rentalResult.rental;
            } else if (existingRide.service_type === "freight") {
                const {
                    delivery_otp,
                    otp,
                    proof_of_delivery_photo,
                    recipient_confirmed_name,
                    recipient_relationship,
                    delivery_notes,
                    pod_latitude,
                    pod_longitude,
                    cod_collected,
                    cod_collected_amount,
                    actual_waiting_mins
                } = req.body || {};

                if (proof_of_delivery_photo !== undefined && proof_of_delivery_photo !== null && String(proof_of_delivery_photo).trim() !== "") {
                    if (!isValidCloudinaryFreightUrl(String(proof_of_delivery_photo).trim())) {
                        return error(res, "proof_of_delivery_photo must be a valid HTTPS Cloudinary image URL", 400);
                    }
                }

                const freightResult = await FreightModel.completeFreightDelivery(rideId, driverUserId, {
                    delivery_otp: delivery_otp !== undefined ? delivery_otp : otp,
                    proof_of_delivery_photo,
                    recipient_confirmed_name,
                    recipient_relationship,
                    delivery_notes,
                    pod_latitude,
                    pod_longitude,
                    cod_collected,
                    cod_collected_amount,
                    actual_waiting_mins,
                    actual_distance_km,
                    actual_duration_mins
                });
                if (!freightResult) {
                    return error(res, "Cannot complete Freight delivery. Check trip status.", 400);
                }
                completed = freightResult.ride;
                completedFreightDetails = FreightModel.sanitizeFreightDetailsForViewer(freightResult.freight, {
                    isPassenger: false,
                    isAssignedDriver: true
                });
            } else {
                completed = await RideModel.completeRide(rideId, driverUserId, {
                    actual_distance_km,
                    actual_duration_mins
                });

                if (!completed) {
                    return error(res, "Cannot complete ride. Check trip status.", 400);
                }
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
                    ...(completedParcelDetails ? { parcel_details: completedParcelDetails } : {}),
                    ...(completedRentalDetails ? { rental_details: completedRentalDetails } : {}),
                    ...(completedFreightDetails ? { freight_details: completedFreightDetails } : {}),
                    loyalty_points_awarded: loyaltyPointsAwarded,
                    commission_charged: commissionCharged,
                    settlement_status: settlementStatus
                }
            });

            return success(
                res,
                completed.service_type === "parcel"
                    ? "Parcel delivered successfully."
                    : (completed.service_type === "rental"
                        ? "Rental trip completed successfully."
                        : (completed.service_type === "freight"
                            ? "Freight cargo delivered successfully."
                            : "Trip completed successfully. Ready to collect payment and rate passenger.")),
                {
                    ...safeRide,
                    ...(completedParcelDetails ? { parcel_details: completedParcelDetails } : {}),
                    ...(completedRentalDetails ? { rental_details: completedRentalDetails } : {}),
                    ...(completedFreightDetails ? { freight_details: completedFreightDetails } : {}),
                    loyalty_points_awarded: loyaltyPointsAwarded,
                    commission_charged: commissionCharged,
                    settlement_status: settlementStatus,
                    ...(settlementError ? { settlement_error: settlementError } : {})
                }
            );
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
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
            const parcelIds = history
                .filter((item) => item?.service_type === "parcel")
                .map((item) => item.id);
            const rentalIds = history
                .filter((item) => item?.service_type === "rental")
                .map((item) => item.id);
            const freightIds = history
                .filter((item) => item?.service_type === "freight")
                .map((item) => item.id);
            const [intercityMap, cabMap, parcelMap, rentalMap, freightMap] = await Promise.all([
                intercityIds.length ? VerticalModel.getCityToCityDetailsByRideIds(intercityIds) : Promise.resolve({}),
                cabIds.length ? CabModel.getCabBookingDetailsByRideIds(cabIds) : Promise.resolve({}),
                parcelIds.length ? ParcelModel.getParcelDetailsByRideIds(parcelIds) : Promise.resolve({}),
                rentalIds.length ? RentalModel.getRentalDetailsByRideIds(rentalIds) : Promise.resolve({}),
                freightIds.length ? FreightModel.getFreightDetailsByRideIds(freightIds) : Promise.resolve({})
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
                if (item?.service_type === "parcel") {
                    const isPassenger = normalizeUuid(item.passenger_user_id) === normalizeUuid(req.user.id);
                    const isAssignedDriver = Boolean(item.driver_user_id) && normalizeUuid(item.driver_user_id) === normalizeUuid(req.user.id);
                    return {
                        ...safeItem,
                        parcel_details: ParcelModel.sanitizeParcelDetailsForViewer(parcelMap[item.id] || null, {
                            isPassenger,
                            isAssignedDriver
                        })
                    };
                }
                if (item?.service_type === "rental") {
                    return {
                        ...safeItem,
                        rental_details: rentalMap[item.id] || null
                    };
                }
                if (item?.service_type === "freight") {
                    const isPassenger = normalizeUuid(item.passenger_user_id) === normalizeUuid(req.user.id);
                    const isAssignedDriver = Boolean(item.driver_user_id) && normalizeUuid(item.driver_user_id) === normalizeUuid(req.user.id);
                    return {
                        ...safeItem,
                        freight_details: FreightModel.sanitizeFreightDetailsForViewer(freightMap[item.id] || null, {
                            isPassenger,
                            isAssignedDriver
                        })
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
