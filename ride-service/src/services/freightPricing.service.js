const { createHttpError } = require("../utils/validation");
const {
    round2,
    normalizeVehicleCode,
    validateLatLng,
    validateAndNormalizeStops,
    isHourInNightWindow
} = require("./cabPricing.service");

const DEFAULT_FREIGHT_WEIGHT_LIMITS = {
    rickshaw_xs: 300,
    small_truck_s: 1000,
    medium_truck_m: 3000,
    large_truck_l: 7000,
    closed_truck: 5000
};

const VALID_FREIGHT_CATEGORIES = new Set([
    "rickshaw_xs",
    "small_truck_s",
    "medium_truck_m",
    "large_truck_l",
    "closed_truck"
]);

const FREIGHT_CATEGORY_ALIASES = {
    rickshaw_xs: "rickshaw_xs",
    rickshaw: "rickshaw_xs",
    rikshaw: "rickshaw_xs",
    "freight rickshaw": "rickshaw_xs",
    small_truck_s: "small_truck_s",
    small_truck: "small_truck_s",
    "small truck": "small_truck_s",
    suzuki: "small_truck_s",
    medium_truck_m: "medium_truck_m",
    medium_truck: "medium_truck_m",
    "medium truck": "medium_truck_m",
    mazda: "medium_truck_m",
    large_truck_l: "large_truck_l",
    large_truck: "large_truck_l",
    "large truck": "large_truck_l",
    heavy_truck_l: "large_truck_l",
    heavy_truck: "large_truck_l",
    closed_truck: "closed_truck",
    closed_body_truck: "closed_truck",
    "closed body truck": "closed_truck"
};

const VALID_PICKUP_URGENCIES = new Set(["within_20_mins", "within_1_hour", "scheduled"]);
const PROHIBITED_KEYWORDS = [
    "weapon", "firearm", "gun", "ammunition", "explosive", "firework",
    "narcotic", "cocaine", "heroin", "meth", "illegal drug", "contraband",
    "radioactive", "human organ"
];

function canonicalizeFreightCategory(raw) {
    const clean = String(raw || "").trim().toLowerCase();
    if (!clean) return null;
    if (FREIGHT_CATEGORY_ALIASES[clean]) return FREIGHT_CATEGORY_ALIASES[clean];
    if (VALID_FREIGHT_CATEGORIES.has(clean)) return clean;
    return null;
}

function resolveFreightCategoryAndCode({ vehicleTypeCode, vehicleCategory, freightSettings }) {
    const rawCode = normalizeVehicleCode(vehicleTypeCode);
    const rawCategory = String(vehicleCategory || "").trim().toLowerCase();

    const enumFromCategory = canonicalizeFreightCategory(rawCategory);
    if (rawCategory && !enumFromCategory) {
        throw createHttpError(
            `Invalid freight vehicle_category "${rawCategory}". Allowed: ${Array.from(VALID_FREIGHT_CATEGORIES).join(", ")}`,
            400
        );
    }

    const enumFromCode = canonicalizeFreightCategory(rawCode);
    const resolvedEnum = enumFromCategory || enumFromCode;

    if (!resolvedEnum) {
        // Reject passenger-only non-freight codes cleanly instead of letting Postgres fail later
        if (!rawCode) {
            throw createHttpError("vehicle_category or freight vehicle_type_code is required", 400);
        }
    }

    const effectiveVehicleCode = rawCode || resolvedEnum;
    const allowed = Array.isArray(freightSettings?.allowed_vehicle_codes)
        ? freightSettings.allowed_vehicle_codes.map(normalizeVehicleCode).filter(Boolean)
        : [];

    if (allowed.length > 0) {
        const matchesAllowed = allowed.includes(effectiveVehicleCode)
            || (resolvedEnum && allowed.includes(resolvedEnum))
            || allowed.some((a) => canonicalizeFreightCategory(a) && canonicalizeFreightCategory(a) === resolvedEnum);
        if (!matchesAllowed) {
            throw createHttpError(
                `Vehicle category "${effectiveVehicleCode}" is not enabled for Freight deliveries`,
                403
            );
        }
    }

    if (enumFromCategory && rawCode && enumFromCode && enumFromCategory !== enumFromCode) {
        throw createHttpError(
            `vehicle_type_code "${rawCode}" conflicts with Freight category "${enumFromCategory}"`,
            400
        );
    }
    if (["bike", "car", "premium"].includes(effectiveVehicleCode)) {
        throw createHttpError(`Passenger vehicle "${effectiveVehicleCode}" is not eligible for Freight cargo`, 400);
    }

    return {
        vehicleCategoryEnum: resolvedEnum || "small_truck_s",
        vehicleTypeCode: effectiveVehicleCode
    };
}

function isDriverVehicleEligibleForFreight({ driverVehicleCode, requestedVehicleCode, requestedCategory }) {
    const cleanDriver = normalizeVehicleCode(driverVehicleCode);
    if (!cleanDriver) return false;
    if (["bike", "car", "premium"].includes(cleanDriver)) return false;

    const cleanRequested = normalizeVehicleCode(requestedVehicleCode);
    if (cleanRequested && cleanDriver === cleanRequested) return true;

    const driverCat = canonicalizeFreightCategory(cleanDriver);
    const reqCat = canonicalizeFreightCategory(requestedCategory) || canonicalizeFreightCategory(cleanRequested);
    return Boolean(driverCat && reqCat && driverCat === reqCat);
}

function assertNoProhibitedKeywords(text, fieldLabel) {
    const lower = String(text || "").toLowerCase();
    for (const kw of PROHIBITED_KEYWORDS) {
        const pattern = new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}s?\\b`, "i");
        if (pattern.test(lower)) {
            throw createHttpError(`${fieldLabel} contains prohibited cargo content ("${kw}")`, 400);
        }
    }
}

function sanitizeOptionalPhone(raw, fieldName, { required = false } = {}) {
    const text = String(raw || "").trim();
    if (!text) {
        if (required) throw createHttpError(`${fieldName} is required`, 400);
        return null;
    }
    const digits = text.replace(/[^\d+]/g, "");
    if (digits.length < 7 || digits.length > 20) {
        throw createHttpError(`${fieldName} must be a valid phone number (7–20 digits)`, 400);
    }
    return text.slice(0, 25);
}

function maskPhoneForPreAcceptance(phone) {
    const clean = String(phone || "").trim();
    if (!clean) return "";
    if (clean.length <= 4) return "****";
    return `${clean.slice(0, Math.min(4, clean.length - 3))}****${clean.slice(-3)}`;
}

function isValidCloudinaryFreightUrl(rawUrl) {
    const clean = String(rawUrl || "").trim();
    if (!clean) return false;
    try {
        const parsed = new URL(clean);
        return (
            parsed.protocol === "https:"
            && parsed.hostname === "res.cloudinary.com"
            && parsed.pathname.includes("/sastisawari/")
        );
    } catch {
        return false;
    }
}

function parseDimensionsVolumeCbm(rawDims) {
    if (rawDims === undefined || rawDims === null || String(rawDims).trim() === "") {
        return { dimensions_cm: null, volume_cbm: null };
    }
    const trimmed = String(rawDims).trim();
    if (trimmed.length > 60 || !/^[0-9]+(\.[0-9]+)?(\s*[xX*]\s*[0-9]+(\.[0-9]+)?){2}(\s*cm)?$/.test(trimmed)) {
        throw createHttpError("dimensions_cm must be formatted like '120x80x90' (L x W x H in cm)", 400);
    }
    const parts = trimmed
        .replace(/cm$/i, "")
        .split(/[xX*]/)
        .map((p) => Number(p.trim()));
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n) || n <= 0)) {
        throw createHttpError("dimensions_cm requires 3 positive numbers", 400);
    }
    const volumeCbm = Number(((parts[0] * parts[1] * parts[2]) / 1000000).toFixed(4));
    return { dimensions_cm: trimmed.slice(0, 60), volume_cbm: volumeCbm };
}

function getEffectiveFreightMaxWeightKg({ categoryEnum, vehicleType = null, freightVehicleFare = null, freightSettings = null }) {
    let limit = null;
    if (freightVehicleFare?.max_weight_kg_override != null && Number(freightVehicleFare.max_weight_kg_override) > 0) {
        limit = Number(freightVehicleFare.max_weight_kg_override);
    } else if (vehicleType?.max_weight_kg != null && Number(vehicleType.max_weight_kg) > 0) {
        limit = Number(vehicleType.max_weight_kg);
    } else if (DEFAULT_FREIGHT_WEIGHT_LIMITS[categoryEnum]) {
        limit = DEFAULT_FREIGHT_WEIGHT_LIMITS[categoryEnum];
    }
    const globalMax = Number(freightSettings?.max_weight_kg || 0);
    if (globalMax > 0) {
        limit = limit !== null ? Math.min(limit, globalMax) : globalMax;
    }
    return limit !== null ? round2(limit) : null;
}

function checkVehicleEligibilityForFreight({
    vehicleType = null,
    vehicleCategoryEnum,
    vehicleTypeCode,
    freightSettings,
    freightVehicleFare = null,
    weightKg = null,
    volumeCbm = null
}) {
    if (vehicleType && vehicleType.is_active === false) {
        return { eligible: false, reason: `Vehicle category "${vehicleType.code}" is inactive` };
    }
    if (freightVehicleFare && freightVehicleFare.is_active === false) {
        return { eligible: false, reason: `Freight fare rule for "${vehicleTypeCode}" is disabled` };
    }

    const maxWeightKg = getEffectiveFreightMaxWeightKg({
        categoryEnum: vehicleCategoryEnum,
        vehicleType,
        freightVehicleFare,
        freightSettings
    });
    if (weightKg != null && maxWeightKg !== null && Number(weightKg) > maxWeightKg) {
        return {
            eligible: false,
            reason: `Cargo weight (${weightKg} kg) exceeds max capacity (${maxWeightKg} kg) for "${vehicleTypeCode}"`
        };
    }

    const maxVolumeCbm = freightVehicleFare?.max_volume_cbm != null ? Number(freightVehicleFare.max_volume_cbm) : null;
    if (volumeCbm != null && maxVolumeCbm != null && Number(volumeCbm) > maxVolumeCbm) {
        return {
            eligible: false,
            reason: `Cargo volume (${volumeCbm} cbm) exceeds max volume (${maxVolumeCbm} cbm) for "${vehicleTypeCode}"`
        };
    }

    return { eligible: true, maxWeightKg, maxVolumeCbm };
}

function validateAndNormalizeFreightInput({
    verticalInput = {},
    vehicleTypeCode,
    paymentMethod = "cash",
    scheduledPickupAt = null,
    freightSettings
}) {
    const resolvedVehicle = resolveFreightCategoryAndCode({
        vehicleTypeCode,
        vehicleCategory: verticalInput.vehicle_category,
        freightSettings
    });

    const cargoDescription = String(verticalInput.cargo_description || "").trim();
    if (cargoDescription.length < 2 || cargoDescription.length > 1000) {
        throw createHttpError("cargo_description is required (2–1000 characters)", 400);
    }
    assertNoProhibitedKeywords(cargoDescription, "cargo_description");

    const cargoType = verticalInput.cargo_type != null && String(verticalInput.cargo_type).trim() !== ""
        ? String(verticalInput.cargo_type).trim().slice(0, 80)
        : null;
    if (cargoType) assertNoProhibitedKeywords(cargoType, "cargo_type");

    const pickupUrgency = String(
        verticalInput.pickup_urgency || (scheduledPickupAt ? "scheduled" : "within_20_mins")
    ).trim().toLowerCase();
    if (!VALID_PICKUP_URGENCIES.has(pickupUrgency)) {
        throw createHttpError("pickup_urgency must be 'within_20_mins', 'within_1_hour', or 'scheduled'", 400);
    }
    if (pickupUrgency === "scheduled" && !scheduledPickupAt) {
        throw createHttpError("scheduled_pickup_at is required when pickup_urgency is 'scheduled'", 400);
    }
    if (scheduledPickupAt && Number(freightSettings?.advance_booking_min_minutes || 0) > 0) {
        const diffMins = (scheduledPickupAt.getTime() - Date.now()) / 60000;
        if (diffMins < Number(freightSettings.advance_booking_min_minutes)) {
            throw createHttpError(
                `Scheduled Freight pickup requires at least ${freightSettings.advance_booking_min_minutes} minutes advance notice`,
                400
            );
        }
    }

    const rawLoaders = verticalInput.loaders_count !== undefined && verticalInput.loaders_count !== null
        ? Number(verticalInput.loaders_count)
        : 0;
    const maxLoaders = Number(freightSettings?.max_loaders ?? 4);
    if (!Number.isInteger(rawLoaders) || rawLoaders < 0 || rawLoaders > maxLoaders) {
        throw createHttpError(`loaders_count must be an integer between 0 and ${maxLoaders}`, 400);
    }

    let weightKg = null;
    if (verticalInput.weight_kg !== undefined && verticalInput.weight_kg !== null && String(verticalInput.weight_kg).trim() !== "") {
        const parsedWeight = Number(verticalInput.weight_kg);
        if (!Number.isFinite(parsedWeight) || parsedWeight <= 0) {
            throw createHttpError("weight_kg must be a positive number", 400);
        }
        weightKg = round2(parsedWeight);
    }

    const { dimensions_cm, volume_cbm } = parseDimensionsVolumeCbm(verticalInput.dimensions_cm);

    let packagesCount = 1;
    if (verticalInput.packages_count !== undefined && verticalInput.packages_count !== null && String(verticalInput.packages_count).trim() !== "") {
        const parsedPkg = Number(verticalInput.packages_count);
        if (!Number.isInteger(parsedPkg) || parsedPkg < 1 || parsedPkg > 10000) {
            throw createHttpError("packages_count must be an integer between 1 and 10000", 400);
        }
        packagesCount = parsedPkg;
    }

    let cargoPhotoUrl = null;
    if (verticalInput.cargo_photo_url && String(verticalInput.cargo_photo_url).trim()) {
        const cleanUrl = String(verticalInput.cargo_photo_url).trim();
        if (!isValidCloudinaryFreightUrl(cleanUrl)) {
            throw createHttpError(
                "cargo_photo_url must be a valid HTTPS Cloudinary URL from /api/v1/media/upload",
                400
            );
        }
        cargoPhotoUrl = cleanUrl.slice(0, 500);
    }

    const isFragile = Boolean(verticalInput.is_fragile);
    const insuranceRequested = Boolean(verticalInput.insurance_requested);
    let declaredValue = 0;
    if (verticalInput.declared_value !== undefined && verticalInput.declared_value !== null && String(verticalInput.declared_value).trim() !== "") {
        const parsedVal = Number(verticalInput.declared_value);
        if (!Number.isFinite(parsedVal) || parsedVal < 0) {
            throw createHttpError("declared_value must be a non-negative number", 400);
        }
        const maxDeclared = Number(freightSettings?.max_declared_value ?? 500000);
        if (maxDeclared > 0 && parsedVal > maxDeclared) {
            throw createHttpError(`declared_value cannot exceed Rs ${maxDeclared}`, 400);
        }
        declaredValue = round2(parsedVal);
    }

    const receiverPays = Boolean(verticalInput.receiver_pays);
    if (receiverPays && freightSettings?.receiver_pays_enabled === false) {
        throw createHttpError("Receiver-pays (COD) option is currently disabled for Freight", 400);
    }
    if (receiverPays && paymentMethod !== "cash") {
        throw createHttpError("receiver_pays (Cash on Delivery) requires payment_method to be 'cash'", 400);
    }

    const senderName = verticalInput.sender_name != null && String(verticalInput.sender_name).trim() !== ""
        ? String(verticalInput.sender_name).trim().slice(0, 100)
        : null;
    const senderPhone = sanitizeOptionalPhone(
        verticalInput.sender_phone_masked ?? verticalInput.sender_phone,
        "sender_phone_masked"
    );

    const receiverName = verticalInput.receiver_name != null && String(verticalInput.receiver_name).trim() !== ""
        ? String(verticalInput.receiver_name).trim().slice(0, 100)
        : null;
    if (receiverPays && (!receiverName || receiverName.length < 2)) {
        throw createHttpError("receiver_name (2–100 characters) is required when receiver_pays is enabled", 400);
    }
    const receiverPhone = sanitizeOptionalPhone(
        verticalInput.receiver_phone_masked ?? verticalInput.receiver_phone,
        "receiver_phone_masked",
        { required: receiverPays }
    );

    const specialInstructions = verticalInput.special_instructions != null
        ? String(verticalInput.special_instructions).trim().slice(0, 500)
        : null;

    return {
        vehicle_category: resolvedVehicle.vehicleCategoryEnum,
        vehicle_type_code: resolvedVehicle.vehicleTypeCode,
        cargo_description: cargoDescription,
        cargo_type: cargoType,
        cargo_photo_url: cargoPhotoUrl,
        pickup_urgency: pickupUrgency,
        loaders_count: rawLoaders,
        closed_body_required: Boolean(verticalInput.closed_body_required) || resolvedVehicle.vehicleCategoryEnum === "closed_truck",
        passenger_assist_ride: Boolean(verticalInput.passenger_assist_ride),
        weight_kg: weightKg,
        dimensions_cm,
        volume_cbm,
        packages_count: packagesCount,
        is_fragile: isFragile,
        declared_value: declaredValue,
        insurance_requested: insuranceRequested,
        special_instructions: specialInstructions,
        sender_name: senderName,
        sender_phone_masked: senderPhone,
        receiver_name: receiverName,
        receiver_phone_masked: receiverPhone,
        receiver_pays: receiverPays,
        payment_responsibility: receiverPays ? "receiver" : "sender"
    };
}

function haversineKm(lat1, lng1, lat2, lng2) {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const R = 6371;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function resolveValidatedFreightRoute({
    pickupLat,
    pickupLng,
    destLat,
    destLng,
    stops = [],
    clientDistanceKm = null,
    clientDurationMins = null
}) {
    const pickup = validateLatLng(pickupLat, pickupLng, "Pickup");
    const destination = validateLatLng(destLat, destLng, "Destination");
    const normalizedStops = validateAndNormalizeStops(stops);

    const points = [
        { lat: pickup.lat, lng: pickup.lng },
        ...normalizedStops.map((s) => ({ lat: s.latitude, lng: s.longitude })),
        { lat: destination.lat, lng: destination.lng }
    ];

    let geodesicKm = 0;
    for (let i = 0; i < points.length - 1; i += 1) {
        geodesicKm += haversineKm(points[i].lat, points[i].lng, points[i + 1].lat, points[i + 1].lng);
    }
    geodesicKm = round2(Math.max(geodesicKm, 0.5));

    let finalDistanceKm = geodesicKm;
    let distanceSource = "server_geodesic";
    if (clientDistanceKm !== undefined && clientDistanceKm !== null && String(clientDistanceKm).trim() !== "") {
        const parsed = Number(clientDistanceKm);
        if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 2000) {
            throw createHttpError("estimated_distance_km must be positive and at most 2000 km for Freight", 400);
        }
        if (parsed < geodesicKm * 0.7) {
            throw createHttpError(
                `estimated_distance_km (${parsed} km) is implausibly lower than straight-line route distance (${geodesicKm} km)`,
                400
            );
        }
        finalDistanceKm = round2(parsed);
        distanceSource = "client_validated";
    }

    const parsedDuration =
        clientDurationMins !== undefined && clientDurationMins !== null && Number(clientDurationMins) > 0
            ? Math.round(Number(clientDurationMins))
            : Math.max(10, Math.round((finalDistanceKm / 30) * 60));

    return {
        pickup,
        destination,
        stops: normalizedStops,
        geodesic_km: geodesicKm,
        distance_km: finalDistanceKm,
        duration_mins: parsedDuration,
        distance_source: distanceSource
    };
}

function calculateFreightFareBreakdown({
    rule,
    pricingSource = "vehicle_default",
    zone = null,
    vehicleTypeCode,
    vehicleCategoryEnum,
    distanceKm,
    durationMins,
    stopsCount = 0,
    loadersCount = 0,
    closedBodyRequired = false,
    passengerAssistRide = false,
    isFragile = false,
    declaredValue = 0,
    insuranceRequested = false,
    receiverPays = false,
    isNightWindow = false,
    freightSettings = {}
}) {
    const baseFare = round2(rule.base_fare || 0);
    const minDistanceKm = round2(rule.min_distance_km || 0);
    const minFare = round2(rule.min_fare || 0);
    const perKmRate = round2(rule.per_km_rate || 0);
    const perMinuteRate = round2(rule.per_minute_rate || 0);

    const extraDistanceKm = round2(Math.max(0, Number(distanceKm || 0) - minDistanceKm));
    const distanceCharge = round2(extraDistanceKm * perKmRate);
    const durationCharge = round2(Math.max(0, Number(durationMins || 0)) * perMinuteRate);
    const rawVehicleTotal = round2(baseFare + distanceCharge + durationCharge);
    const minimumApplied = rawVehicleTotal < minFare;
    const vehicleTripSubtotal = round2(Math.max(rawVehicleTotal, minFare));
    const minimumFareAdjustment = minimumApplied ? round2(minFare - rawVehicleTotal) : 0;

    const loaderRate = Number(rule.loader_rate_per_person ?? freightSettings.loader_rate_per_person ?? 500);
    const loadersCharge = round2(Math.max(0, Number(loadersCount || 0)) * loaderRate);

    const closedRate = Number(rule.closed_body_surcharge ?? freightSettings.closed_body_surcharge ?? 0);
    const closedBodySurcharge = closedBodyRequired && vehicleCategoryEnum !== "closed_truck" ? round2(closedRate) : 0;

    const passengerAssistCharge = passengerAssistRide ? round2(freightSettings.passenger_assist_fee || 0) : 0;
    const extraStopsCharge = round2(Math.max(0, Number(stopsCount || 0)) * Number(freightSettings.extra_stop_fee || 0));
    const fragileSurcharge = isFragile ? round2(freightSettings.fragile_surcharge || 0) : 0;
    const insuranceFee = insuranceRequested && Number(declaredValue) > 0
        ? round2((Number(declaredValue) * Number(freightSettings.insurance_percent || 0)) / 100)
        : 0;
    const codFee = receiverPays ? round2(freightSettings.cod_fee || 0) : 0;
    const nightSurcharge = isNightWindow ? round2(rule.night_surcharge_flat || 0) : 0;

    const recommendedFare = round2(
        vehicleTripSubtotal
        + loadersCharge
        + closedBodySurcharge
        + passengerAssistCharge
        + extraStopsCharge
        + fragileSurcharge
        + insuranceFee
        + codFee
        + nightSurcharge
    );

    const pct = Math.min(Math.max(Number(freightSettings.default_min_bid_below_percent ?? 10), 0), 100);
    const minAllowedBidFare = freightSettings.bidding_enabled === false
        ? recommendedFare
        : round2(recommendedFare * (1 - pct / 100));

    return {
        pricing_source: pricingSource,
        zone_id: zone?.id || null,
        zone_name: zone?.name || null,
        vehicle_type_code: vehicleTypeCode,
        vehicle_category: vehicleCategoryEnum,
        distance_km: round2(distanceKm),
        duration_mins: durationMins,
        stops_count: stopsCount,
        base_fare: baseFare,
        min_distance_km: minDistanceKm,
        min_fare: minFare,
        extra_distance_km: extraDistanceKm,
        per_km_rate: perKmRate,
        per_minute_rate: perMinuteRate,
        distance_charge: distanceCharge,
        duration_charge: durationCharge,
        minimum_fare_adjustment: minimumFareAdjustment,
        vehicle_base_charge: vehicleTripSubtotal,
        loaders_count: loadersCount,
        loader_rate_per_person: round2(loaderRate),
        loaders_charge: loadersCharge,
        closed_body_required: Boolean(closedBodyRequired),
        closed_body_surcharge: closedBodySurcharge,
        passenger_assist_ride: Boolean(passengerAssistRide),
        passenger_assist_charge: passengerAssistCharge,
        extra_stops_charge: extraStopsCharge,
        fragile_surcharge: fragileSurcharge,
        insurance_fee: insuranceFee,
        cod_fee: codFee,
        night_surcharge_applied: nightSurcharge,
        waiting_free_minutes: Number(freightSettings.waiting_free_minutes ?? 15),
        waiting_charge_per_min: round2(freightSettings.waiting_charge_per_min ?? 0),
        recommended_fare: recommendedFare,
        min_allowed_bid_fare: minAllowedBidFare
    };
}

module.exports = {
    DEFAULT_FREIGHT_WEIGHT_LIMITS,
    VALID_FREIGHT_CATEGORIES,
    VALID_PICKUP_URGENCIES,
    canonicalizeFreightCategory,
    resolveFreightCategoryAndCode,
    isDriverVehicleEligibleForFreight,
    assertNoProhibitedKeywords,
    maskPhoneForPreAcceptance,
    isValidCloudinaryFreightUrl,
    checkVehicleEligibilityForFreight,
    validateAndNormalizeFreightInput,
    resolveValidatedFreightRoute,
    calculateFreightFareBreakdown,
    isHourInNightWindow
};
