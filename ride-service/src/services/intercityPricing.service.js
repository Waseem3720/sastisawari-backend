const { createHttpError } = require("../utils/validation");

const TOLL_MODES = new Set(["included_in_fare", "charged_separately", "corridor_calculated"]);
const CORRIDOR_TOLL_MODES = new Set(["use_global", "included_in_fare", "charged_separately", "corridor_calculated"]);
const SHARED_PRICING_MODES = new Set(["split_total_by_capacity", "fixed_per_seat", "percentage_of_personal"]);

function round2(value) {
    return Number(Number(value || 0).toFixed(2));
}

function haversineKm(lat1, lng1, lat2, lng2) {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const R = 6371;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2
        + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function normalizeCityName(name) {
    return String(name || "").trim().replace(/\s+/g, " ");
}

function normalizeVehicleCode(code) {
    return String(code || "").trim().toLowerCase();
}

function resolveValidatedDistance({
    originCity,
    destinationCity,
    requestedDistanceKm,
    pickupLatitude,
    pickupLongitude,
    destinationLatitude,
    destinationLongitude
}) {
    const cityDirectKm = haversineKm(
        Number(originCity.latitude),
        Number(originCity.longitude),
        Number(destinationCity.latitude),
        Number(destinationCity.longitude)
    );

    const hasPickupDestCoords =
        Number.isFinite(Number(pickupLatitude)) &&
        Number.isFinite(Number(pickupLongitude)) &&
        Number.isFinite(Number(destinationLatitude)) &&
        Number.isFinite(Number(destinationLongitude));

    const routeDirectKm = hasPickupDestCoords
        ? haversineKm(
            Number(pickupLatitude),
            Number(pickupLongitude),
            Number(destinationLatitude),
            Number(destinationLongitude)
        )
        : cityDirectKm;

    const baselineKm = round2(Math.max(cityDirectKm, routeDirectKm, 1));

    if (requestedDistanceKm === undefined || requestedDistanceKm === null || requestedDistanceKm === "") {
        return {
            distance_km: baselineKm,
            geodesic_km: baselineKm,
            distance_source: "server_calculated"
        };
    }

    const parsed = Number(requestedDistanceKm);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 10000) {
        throw createHttpError("estimated_distance_km must be a valid positive number up to 10,000 km", 400);
    }

    // Prevent client-supplied distances that materially undercut physical city-to-city separation
    const minCredibleKm = round2(cityDirectKm * 0.7);
    if (minCredibleKm > 1 && parsed < minCredibleKm) {
        throw createHttpError(
            `estimated_distance_km (${parsed} km) is below the minimum credible corridor distance (${minCredibleKm} km)`,
            400
        );
    }

    return {
        distance_km: round2(parsed),
        geodesic_km: baselineKm,
        distance_source: "client_validated"
    };
}

function resolveEffectiveToll({ corridor, settings }) {
    if (!settings || settings.motorway_toll_enabled === false) {
        return {
            toll_mode: "included_in_fare",
            toll_amount: 0,
            toll_included_in_fare: true,
            toll_added_to_total: 0,
            toll_disclosure_note: settings?.toll_disclosure_note || "No motorway toll applied."
        };
    }

    const corridorMode = corridor?.toll_mode && corridor.toll_mode !== "use_global"
        ? corridor.toll_mode
        : settings.default_toll_mode || "included_in_fare";

    const mode = TOLL_MODES.has(corridorMode) ? corridorMode : "included_in_fare";

    if (mode === "included_in_fare") {
        return {
            toll_mode: "included_in_fare",
            toll_amount: 0,
            toll_included_in_fare: true,
            toll_added_to_total: 0,
            toll_disclosure_note: settings.toll_disclosure_note || "Motorway & toll charges are included in the fare."
        };
    }

    if (mode === "charged_separately") {
        const corridorOverride = corridor && corridor.toll_mode === "charged_separately" && Number(corridor.toll_amount) > 0;
        const tollAmount = round2(corridorOverride ? corridor.toll_amount : settings.separate_toll_amount);
        return {
            toll_mode: "charged_separately",
            toll_amount: tollAmount,
            toll_included_in_fare: false,
            toll_added_to_total: 0,
            toll_disclosure_note: settings.toll_disclosure_note || "Motorway & toll charges are paid separately from the ride fare."
        };
    }

    // corridor_calculated
    const tollAmount = round2(
        corridor && Number(corridor.toll_amount) > 0
            ? corridor.toll_amount
            : settings.corridor_default_toll_amount
    );
    return {
        toll_mode: "corridor_calculated",
        toll_amount: tollAmount,
        toll_included_in_fare: false,
        toll_added_to_total: tollAmount,
        toll_disclosure_note: settings.toll_disclosure_note || "Corridor motorway toll added transparently to total."
    };
}

function resolveFallbackRule(settings, vehicleTypeCode) {
    if (!settings?.fallback_enabled) {
        throw createHttpError(
            "No active corridor matches this route and distance-based fallback pricing is disabled",
            400
        );
    }

    const normalizedCode = normalizeVehicleCode(vehicleTypeCode);
    const rates = Array.isArray(settings.vehicle_rates) ? settings.vehicle_rates : [];
    const override = rates.find(
        (row) => row && row.is_active && normalizeVehicleCode(row.vehicle_type_code) === normalizedCode
    );

    if (override) {
        return {
            rate_scope: "vehicle_fallback",
            base_fare: round2(override.base_fare),
            per_km_rate: round2(override.per_km_rate),
            min_fare: round2(override.min_fare),
            min_distance_km: round2(settings.fallback_min_distance_km)
        };
    }

    return {
        rate_scope: "global_fallback",
        base_fare: round2(settings.fallback_base_fare),
        per_km_rate: round2(settings.fallback_per_km_rate),
        min_fare: round2(settings.fallback_min_fare),
        min_distance_km: round2(settings.fallback_min_distance_km)
    };
}

function calculateIntercityFareBreakdown({
    corridor = null,
    settings,
    distanceKm,
    vehicleTypeCode,
    vehicleSeatingCapacity = 4,
    rideType = "personal",
    seatsRequested = 1,
    availableSeats = null
}) {
    const mode = String(rideType || "personal").trim().toLowerCase();
    if (!["personal", "shared", "parcel"].includes(mode)) {
        throw createHttpError("ride_type must be 'personal', 'shared', or 'parcel'", 400);
    }

    if (mode === "personal" && settings.personal_enabled === false) {
        throw createHttpError("Personal Intercity bookings are currently disabled", 400);
    }
    if (mode === "shared" && settings.shared_enabled === false) {
        throw createHttpError("Shared Intercity bookings are currently disabled", 400);
    }

    const dist = round2(distanceKm);
    if (!Number.isFinite(dist) || dist <= 0) {
        throw createHttpError("Valid positive route distance is required", 400);
    }

    let pricingSource;
    let baseRouteFare;
    let formulaMeta;

    if (corridor) {
        pricingSource = "corridor";
        const baseFare = round2(corridor.base_fare);
        const includedKm = round2(corridor.included_distance_km);
        const extraKm = round2(Math.max(0, dist - includedKm));
        const extraRate = round2(corridor.extra_per_km_rate);
        const extraDistanceFare = round2(extraKm * extraRate);
        baseRouteFare = round2(baseFare + extraDistanceFare);
        formulaMeta = {
            corridor_id: corridor.id,
            corridor_vehicle_type_code: corridor.vehicle_type_code || null,
            base_fare: baseFare,
            included_distance_km: includedKm,
            extra_distance_km: extraKm,
            extra_per_km_rate: extraRate,
            extra_distance_fare: extraDistanceFare
        };
    } else {
        pricingSource = "fallback";
        const rule = resolveFallbackRule(settings, vehicleTypeCode);
        const chargeableKm = round2(Math.max(dist, rule.min_distance_km));
        const extraKm = round2(Math.max(0, dist - rule.min_distance_km));
        const rawTotal = round2(rule.base_fare + extraKm * rule.per_km_rate);
        baseRouteFare = round2(Math.max(rule.min_fare, rawTotal));
        formulaMeta = {
            rate_scope: rule.rate_scope,
            base_fare: rule.base_fare,
            per_km_rate: rule.per_km_rate,
            min_fare: rule.min_fare,
            min_distance_km: rule.min_distance_km,
            chargeable_distance_km: chargeableKm,
            extra_distance_km: extraKm,
            min_fare_applied: rawTotal < rule.min_fare
        };
    }

    const personalMultiplier = round2(settings.personal_multiplier || 1);
    const personalEquivalentFare = round2(baseRouteFare * personalMultiplier);

    const parsedCapacity = Number.isInteger(Number(vehicleSeatingCapacity)) && Number(vehicleSeatingCapacity) > 0
        ? Number(vehicleSeatingCapacity)
        : 4;
    const minSeats = Math.max(1, parseInt(settings.shared_min_seats_per_booking, 10) || 1);
    const maxBookingSeats = Math.max(minSeats, parseInt(settings.shared_max_seats_per_booking, 10) || parsedCapacity);
    const sharedTotalCapacity = settings.shared_use_vehicle_seating_capacity !== false
        ? parsedCapacity
        : maxBookingSeats;

    let seatsBooked = 1;
    let totalSeatsCapacity = parsedCapacity;
    let pricePerSeat = null;
    let rideSubtotal = personalEquivalentFare;

    if (mode === "shared") {
        const parsedSeats = Number(seatsRequested);
        if (!Number.isInteger(parsedSeats) || parsedSeats < minSeats || parsedSeats > maxBookingSeats) {
            throw createHttpError(
                `Shared seats_requested must be an integer between ${minSeats} and ${maxBookingSeats}`,
                400
            );
        }
        if (parsedSeats > sharedTotalCapacity) {
            throw createHttpError(
                `Requested seats (${parsedSeats}) exceed vehicle shared capacity (${sharedTotalCapacity})`,
                400
            );
        }
        if (availableSeats !== null && availableSeats !== undefined && parsedSeats > Number(availableSeats)) {
            throw createHttpError(
                `Only ${Number(availableSeats)} shared seats remain available for this departure`,
                409
            );
        }

        seatsBooked = parsedSeats;
        totalSeatsCapacity = sharedTotalCapacity;

        const sharedMode = String(settings.shared_pricing_mode || "split_total_by_capacity");
        if (sharedMode === "fixed_per_seat") {
            pricePerSeat = round2(settings.shared_per_seat_rate);
        } else if (sharedMode === "percentage_of_personal") {
            pricePerSeat = round2((personalEquivalentFare * Number(settings.shared_seat_percentage || 30)) / 100);
        } else {
            pricePerSeat = round2(personalEquivalentFare / sharedTotalCapacity);
        }
        rideSubtotal = round2(pricePerSeat * seatsBooked);
    } else if (mode === "personal") {
        seatsBooked = parsedCapacity;
        totalSeatsCapacity = parsedCapacity;
    }

    const toll = resolveEffectiveToll({ corridor, settings });
    const estimatedFareTotal = round2(rideSubtotal + toll.toll_added_to_total);
    const estimatedTotalWithToll = round2(rideSubtotal + toll.toll_amount);

    return {
        pricing_source: pricingSource,
        ride_type: mode,
        distance_km: dist,
        vehicle_type_code: normalizeVehicleCode(vehicleTypeCode),
        total_seats_capacity: totalSeatsCapacity,
        seats_requested: seatsBooked,
        price_per_seat: pricePerSeat,
        personal_equivalent_fare: personalEquivalentFare,
        subtotal_before_toll: rideSubtotal,
        toll_mode: toll.toll_mode,
        toll_amount: toll.toll_amount,
        toll_included_in_fare: toll.toll_included_in_fare,
        toll_added_to_total: toll.toll_added_to_total,
        toll_disclosure_note: toll.toll_disclosure_note,
        estimated_fare_total: estimatedFareTotal,
        estimated_total_with_toll: estimatedTotalWithToll,
        formula: formulaMeta
    };
}

module.exports = {
    TOLL_MODES,
    CORRIDOR_TOLL_MODES,
    SHARED_PRICING_MODES,
    round2,
    haversineKm,
    normalizeCityName,
    normalizeVehicleCode,
    resolveValidatedDistance,
    resolveEffectiveToll,
    calculateIntercityFareBreakdown
};
