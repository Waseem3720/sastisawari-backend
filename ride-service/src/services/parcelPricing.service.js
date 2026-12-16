const { createHttpError } = require("../utils/validation");
const {
    round2,
    normalizeVehicleCode,
    haversineKm,
    validateLatLng,
    validateAndNormalizeStops,
    isHourInNightWindow
} = require("./cabPricing.service");

const DEFAULT_WEIGHT_TIERS = [
    { code: "small_5kg", label: "Small (Up to 5 kg)", max_kg: 5, surcharge: 0, is_active: true },
    { code: "medium_15kg", label: "Medium (5–15 kg)", max_kg: 15, surcharge: 60, is_active: true },
    { code: "large_20kg", label: "Large (15–20 kg)", max_kg: 20, surcharge: 120, is_active: true },
    { code: "heavy_30kg", label: "Heavy (20–30 kg)", max_kg: 30, surcharge: 220, is_active: true }
];

const VALID_WEIGHT_TIER_CODES = new Set(["small_5kg", "medium_15kg", "large_20kg", "heavy_30kg"]);
const VALID_DELIVERY_MODES = new Set(["to_door", "to_building"]);
const PROHIBITED_KEYWORDS = [
    "weapon", "firearm", "gun", "ammunition", "explosive", "firework",
    "narcotic", "cocaine", "heroin", "meth", "illegal drug", "contraband",
    "hazardous", "radioactive", "corrosive acid", "human organ"
];

function sanitizePhoneDisplay(raw, fieldName) {
    const text = String(raw || "").trim();
    if (!text) {
        throw createHttpError(`${fieldName} is required`, 400);
    }
    const digits = text.replace(/[^\d+]/g, "");
    if (digits.length < 7 || digits.length > 20) {
        throw createHttpError(`${fieldName} must be a valid phone number (7–20 digits)`, 400);
    }
    return text.slice(0, 20);
}

function maskPhoneForPreAcceptance(phone) {
    const clean = String(phone || "").trim();
    if (!clean) return "";
    if (clean.length <= 4) return "****";
    return `${clean.slice(0, Math.min(4, clean.length - 3))}****${clean.slice(-3)}`;
}

function assertNoProhibitedKeywords(text, fieldLabel) {
    const lower = String(text || "").toLowerCase();
    for (const kw of PROHIBITED_KEYWORDS) {
        const pattern = new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
        if (pattern.test(lower)) {
            throw createHttpError(`${fieldLabel} contains prohibited item content ("${kw}")`, 400);
        }
    }
}

function normalizeWeightTiers(rawTiers) {
    const source = Array.isArray(rawTiers) && rawTiers.length > 0 ? rawTiers : DEFAULT_WEIGHT_TIERS;
    const byCode = new Map();
    for (const item of source) {
        const code = String(item?.code || "").trim().toLowerCase();
        if (!VALID_WEIGHT_TIER_CODES.has(code)) continue;
        byCode.set(code, {
            code,
            label: String(item.label || code).trim(),
            max_kg: Number(item.max_kg) > 0 ? round2(item.max_kg) : 5,
            surcharge: Number(item.surcharge) >= 0 ? round2(item.surcharge) : 0,
            is_active: item.is_active !== false
        });
    }
    for (const def of DEFAULT_WEIGHT_TIERS) {
        if (!byCode.has(def.code)) byCode.set(def.code, { ...def });
    }
    return DEFAULT_WEIGHT_TIERS.map((def) => byCode.get(def.code));
}

function resolveRequiredParcelWeightKg({ weightTierCode, weightKg = null, parcelSettings }) {
    const cleanTier = String(weightTierCode || "small_5kg").trim().toLowerCase();
    if (!VALID_WEIGHT_TIER_CODES.has(cleanTier)) {
        throw createHttpError(
            `Invalid weight_tier "${cleanTier}". Must be one of: ${Array.from(VALID_WEIGHT_TIER_CODES).join(", ")}`,
            400
        );
    }

    const tiers = normalizeWeightTiers(parcelSettings?.weight_tiers);
    const tierConfig = tiers.find((t) => t.code === cleanTier);
    if (!tierConfig || tierConfig.is_active === false) {
        throw createHttpError(`Weight tier "${cleanTier}" is currently disabled`, 400);
    }

    let parsedWeightKg = null;
    if (weightKg !== undefined && weightKg !== null && String(weightKg).trim() !== "") {
        const num = Number(weightKg);
        if (!Number.isFinite(num) || num <= 0 || num > 1000) {
            throw createHttpError("weight_kg must be a positive number", 400);
        }
        parsedWeightKg = round2(num);
        if (parsedWeightKg > tierConfig.max_kg) {
            throw createHttpError(
                `weight_kg (${parsedWeightKg} kg) exceeds max limit (${tierConfig.max_kg} kg) for weight tier "${cleanTier}"`,
                400
            );
        }
    }

    return {
        tierConfig,
        weightKg: parsedWeightKg,
        requiredCapacityKg: parsedWeightKg ?? tierConfig.max_kg
    };
}

function getEffectiveVehicleMaxWeightKg(vehicleType, parcelVehicleFare = null) {
    if (parcelVehicleFare?.max_weight_kg_override != null && Number(parcelVehicleFare.max_weight_kg_override) > 0) {
        return round2(parcelVehicleFare.max_weight_kg_override);
    }
    if (vehicleType?.max_weight_kg != null && Number(vehicleType.max_weight_kg) > 0) {
        return round2(vehicleType.max_weight_kg);
    }
    // Sensible built-in fallbacks only when catalog max_weight_kg was left unset by admin
    const code = normalizeVehicleCode(vehicleType?.code);
    if (code === "bike") return 15;
    if (code === "rikshaw" || code === "rickshaw") return 25;
    return null;
}

function checkVehicleEligibilityForParcel({
    vehicleType,
    parcelSettings,
    parcelVehicleFare = null,
    requiredCapacityKg
}) {
    if (!vehicleType || !vehicleType.is_active) {
        return { eligible: false, reason: "Vehicle category is unknown or inactive" };
    }

    const code = normalizeVehicleCode(vehicleType.code);
    const allowed = Array.isArray(parcelSettings?.allowed_vehicle_codes)
        ? parcelSettings.allowed_vehicle_codes.map(normalizeVehicleCode).filter(Boolean)
        : [];
    if (allowed.length > 0 && !allowed.includes(code)) {
        return {
            eligible: false,
            reason: `Vehicle category "${code}" is not enabled for Parcel deliveries`
        };
    }

    const maxWeightKg = getEffectiveVehicleMaxWeightKg(vehicleType, parcelVehicleFare);
    if (maxWeightKg !== null && requiredCapacityKg > maxWeightKg) {
        return {
            eligible: false,
            reason: `Vehicle category "${code}" max capacity (${maxWeightKg} kg) cannot carry ${requiredCapacityKg} kg parcel`
        };
    }

    return { eligible: true, maxWeightKg };
}

function validateAndNormalizeParcelInput({
    verticalInput = {},
    paymentMethod = "cash",
    parcelSettings
}) {
    const senderName = String(verticalInput.sender_name || "").trim();
    if (senderName.length < 2 || senderName.length > 100) {
        throw createHttpError("sender_name is required (2–100 characters)", 400);
    }
    const senderPhone = sanitizePhoneDisplay(
        verticalInput.sender_phone_masked ?? verticalInput.sender_phone,
        "sender_phone_masked"
    );

    const receiverName = String(verticalInput.receiver_name || "").trim();
    if (receiverName.length < 2 || receiverName.length > 100) {
        throw createHttpError("receiver_name is required (2–100 characters)", 400);
    }
    const receiverPhone = sanitizePhoneDisplay(
        verticalInput.receiver_phone_masked ?? verticalInput.receiver_phone,
        "receiver_phone_masked"
    );

    const deliveryMode = String(verticalInput.delivery_mode || "to_door").trim().toLowerCase();
    if (!VALID_DELIVERY_MODES.has(deliveryMode)) {
        throw createHttpError("delivery_mode must be 'to_door' or 'to_building'", 400);
    }

    const itemCategory = String(verticalInput.item_category || "").trim();
    if (itemCategory.length < 2 || itemCategory.length > 100) {
        throw createHttpError("item_category is required (2–100 characters)", 400);
    }
    assertNoProhibitedKeywords(itemCategory, "item_category");

    const parcelDescription = verticalInput.parcel_description != null
        ? String(verticalInput.parcel_description).trim().slice(0, 500)
        : null;
    if (parcelDescription) {
        assertNoProhibitedKeywords(parcelDescription, "parcel_description");
    }

    const deliveryInstructions = verticalInput.delivery_instructions != null
        ? String(verticalInput.delivery_instructions).trim().slice(0, 500)
        : null;

    let dimensionsCm = null;
    if (verticalInput.dimensions_cm !== undefined && verticalInput.dimensions_cm !== null && String(verticalInput.dimensions_cm).trim() !== "") {
        const rawDims = String(verticalInput.dimensions_cm).trim();
        if (rawDims.length > 60 || !/^[0-9]+(\.[0-9]+)?(\s*[xX*]\s*[0-9]+(\.[0-9]+)?){1,2}(\s*cm)?$/.test(rawDims)) {
            throw createHttpError("dimensions_cm must be formatted like '30x20x15' (positive numbers)", 400);
        }
        dimensionsCm = rawDims.slice(0, 60);
    }

    const weightInfo = resolveRequiredParcelWeightKg({
        weightTierCode: verticalInput.weight_tier || "small_5kg",
        weightKg: verticalInput.weight_kg,
        parcelSettings
    });

    const isFragile = Boolean(verticalInput.is_fragile);
    const insuranceRequested = Boolean(verticalInput.insurance_requested);
    let declaredValue = 0;
    if (verticalInput.declared_value !== undefined && verticalInput.declared_value !== null && String(verticalInput.declared_value).trim() !== "") {
        const parsedVal = Number(verticalInput.declared_value);
        if (!Number.isFinite(parsedVal) || parsedVal < 0) {
            throw createHttpError("declared_value must be a non-negative number", 400);
        }
        const maxDeclared = Number(parcelSettings?.max_declared_value ?? 100000);
        if (maxDeclared > 0 && parsedVal > maxDeclared) {
            throw createHttpError(`declared_value cannot exceed Rs ${maxDeclared}`, 400);
        }
        declaredValue = round2(parsedVal);
    }

    const receiverPays = Boolean(verticalInput.receiver_pays);
    if (receiverPays && parcelSettings?.receiver_pays_enabled === false) {
        throw createHttpError("Receiver-pays (COD) option is currently disabled", 400);
    }
    if (receiverPays && paymentMethod !== "cash") {
        throw createHttpError("receiver_pays (Cash on Delivery) requires payment_method to be 'cash'", 400);
    }

    return {
        sender_name: senderName,
        sender_phone_masked: senderPhone,
        receiver_name: receiverName,
        receiver_phone_masked: receiverPhone,
        delivery_mode: deliveryMode,
        weight_tier: weightInfo.tierConfig.code,
        tier_config: weightInfo.tierConfig,
        weight_kg: weightInfo.weightKg,
        required_capacity_kg: weightInfo.requiredCapacityKg,
        dimensions_cm: dimensionsCm,
        item_category: itemCategory,
        parcel_description: parcelDescription,
        is_fragile: isFragile,
        declared_value: declaredValue,
        insurance_requested: insuranceRequested,
        delivery_instructions: deliveryInstructions,
        receiver_pays: receiverPays,
        payment_responsibility: receiverPays ? "receiver" : "sender"
    };
}

function resolveValidatedParcelRoute({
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
    for (let i = 1; i < points.length; i++) {
        geodesicKm += haversineKm(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng);
    }
    geodesicKm = round2(geodesicKm);

    let distanceKm;
    let distanceSource;
    if (clientDistanceKm !== undefined && clientDistanceKm !== null && clientDistanceKm !== "") {
        const parsed = Number(clientDistanceKm);
        if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 500) {
            throw createHttpError("estimated_distance_km must be a positive number up to 500 km for intra-city Parcel deliveries", 400);
        }
        if (geodesicKm >= 2 && parsed < geodesicKm * 0.7) {
            throw createHttpError(
                `estimated_distance_km (${parsed} km) is implausibly lower than straight-line distance (${geodesicKm} km)`,
                400
            );
        }
        distanceKm = round2(parsed);
        distanceSource = "client_validated";
    } else {
        distanceKm = Math.max(1, round2(geodesicKm * 1.2));
        distanceSource = "server_geodesic";
    }

    let durationMins;
    if (clientDurationMins !== undefined && clientDurationMins !== null && clientDurationMins !== "") {
        const parsedDur = Number(clientDurationMins);
        if (!Number.isFinite(parsedDur) || parsedDur <= 0 || parsedDur > 1440) {
            throw createHttpError("estimated_duration_mins must be a positive number up to 1440 minutes", 400);
        }
        durationMins = Math.round(parsedDur);
    } else {
        durationMins = Math.max(10, Math.round(distanceKm * 2.5));
    }

    return {
        pickup,
        destination,
        stops: normalizedStops,
        geodesic_km: geodesicKm,
        distance_km: distanceKm,
        distance_source: distanceSource,
        duration_mins: durationMins
    };
}

function calculateParcelFareBreakdown({
    rule,
    pricingSource = "vehicle_default",
    zone = null,
    vehicleTypeCode,
    distanceKm,
    durationMins,
    tierConfig,
    deliveryMode = "to_door",
    isFragile = false,
    declaredValue = 0,
    insuranceRequested = false,
    receiverPays = false,
    parcelSettings,
    isNightWindow = false,
    minAcceptAmount = 0,
    minBidBelowPercent = null
}) {
    if (!rule) {
        throw createHttpError(`Parcel fare configuration is missing for vehicle "${vehicleTypeCode}"`, 400);
    }

    const baseFare = round2(rule.base_fare || 0);
    const minDistanceKm = round2(rule.min_distance_km || 0);
    const minFare = round2(rule.min_fare || 0);
    const perKmRate = round2(rule.per_km_rate || 0);
    const perMinRate = round2(rule.per_minute_rate || 0);
    const nightSurcharge = isNightWindow ? round2(rule.night_surcharge_flat || 0) : 0;

    const extraDistanceKm = round2(Math.max(0, Number(distanceKm) - minDistanceKm));
    const distanceCharge = round2(extraDistanceKm * perKmRate);
    const durationCharge = round2(Math.max(0, Number(durationMins)) * perMinRate);
    const rawRouteFare = round2(baseFare + distanceCharge + durationCharge);
    const minFareApplied = rawRouteFare < minFare;
    const baseRouteSubtotal = round2(Math.max(minFare, rawRouteFare));

    const weightTierSurcharge = round2(tierConfig?.surcharge || 0);
    const deliveryModeFee = deliveryMode === "to_door"
        ? round2(parcelSettings?.to_door_fee || 0)
        : round2(parcelSettings?.to_building_fee || 0);
    const fragileSurcharge = isFragile ? round2(parcelSettings?.fragile_surcharge || 0) : 0;
    const insuranceFee = insuranceRequested && Number(declaredValue) > 0
        ? round2((Number(declaredValue) * Number(parcelSettings?.insurance_percent || 0)) / 100)
        : 0;
    const codFee = receiverPays ? round2(parcelSettings?.cod_fee || 0) : 0;

    const recommendedFare = round2(
        baseRouteSubtotal +
        weightTierSurcharge +
        deliveryModeFee +
        fragileSurcharge +
        insuranceFee +
        codFee +
        nightSurcharge
    );

    const effectiveDiscountPct = Math.min(
        Math.max(
            Number(minBidBelowPercent != null ? minBidBelowPercent : (parcelSettings?.default_min_bid_below_percent ?? 0)),
            0
        ),
        100
    );
    const pctFloor = round2(recommendedFare * (1 - effectiveDiscountPct / 100));
    const minAllowedBidFare = round2(Math.max(Number(minAcceptAmount || 0), pctFloor));

    return {
        pricing_source: pricingSource,
        zone_id: zone?.id || null,
        zone_name: zone?.name || null,
        zone_city: zone?.city || null,
        vehicle_type_code: normalizeVehicleCode(vehicleTypeCode),
        distance_km: round2(distanceKm),
        duration_mins: Number(durationMins),
        base_fare: baseFare,
        min_distance_km: minDistanceKm,
        min_fare: minFare,
        extra_distance_km: extraDistanceKm,
        per_km_rate: perKmRate,
        per_minute_rate: perMinRate,
        distance_charge: distanceCharge,
        duration_charge: durationCharge,
        min_fare_applied: minFareApplied,
        base_route_subtotal: baseRouteSubtotal,
        weight_tier: tierConfig?.code || "small_5kg",
        weight_tier_surcharge: weightTierSurcharge,
        delivery_mode: deliveryMode,
        delivery_mode_fee: deliveryModeFee,
        fragile_surcharge: fragileSurcharge,
        insurance_fee: insuranceFee,
        cod_fee: codFee,
        night_surcharge_applied: nightSurcharge,
        recommended_fare: recommendedFare,
        min_allowed_bid_fare: minAllowedBidFare
    };
}

function isValidCloudinaryPodUrl(value) {
    if (typeof value !== "string") return false;
    const candidate = value.trim();
    if (!candidate || candidate.length > 500) return false;
    let parsed;
    try {
        parsed = new URL(candidate);
    } catch {
        return false;
    }
    if (parsed.protocol !== "https:") return false;
    if (parsed.hostname !== "res.cloudinary.com") return false;
    if (!parsed.pathname || parsed.pathname === "/") return false;
    const cloudName = String(process.env.CLOUDINARY_CLOUD_NAME || "").trim();
    if (cloudName && !parsed.pathname.startsWith(`/${cloudName}/`)) return false;
    return true;
}

module.exports = {
    DEFAULT_WEIGHT_TIERS,
    VALID_WEIGHT_TIER_CODES,
    VALID_DELIVERY_MODES,
    normalizeWeightTiers,
    resolveRequiredParcelWeightKg,
    getEffectiveVehicleMaxWeightKg,
    checkVehicleEligibilityForParcel,
    assertNoProhibitedKeywords,
    validateAndNormalizeParcelInput,
    resolveValidatedParcelRoute,
    calculateParcelFareBreakdown,
    isHourInNightWindow,
    maskPhoneForPreAcceptance,
    isValidCloudinaryPodUrl
};
