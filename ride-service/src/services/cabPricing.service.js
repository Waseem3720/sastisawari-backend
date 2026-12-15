const { createHttpError } = require("../utils/validation");

function round2(value) {
    return Number((Number(value) || 0).toFixed(2));
}

function normalizeVehicleCode(code) {
    return String(code || "").trim().toLowerCase();
}

function haversineKm(lat1, lng1, lat2, lng2) {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const R = 6371;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
        Math.sin(dLat / 2) ** 2
        + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function validateLatLng(lat, lng, label = "Location") {
    const pLat = Number(lat);
    const pLng = Number(lng);
    if (!Number.isFinite(pLat) || pLat < -90 || pLat > 90 || !Number.isFinite(pLng) || pLng < -180 || pLng > 180) {
        throw createHttpError(`${label} requires valid latitude (-90..90) and longitude (-180..180)`, 400);
    }
    return { lat: Number(pLat.toFixed(7)), lng: Number(pLng.toFixed(7)) };
}

function validateAndNormalizeStops(stops = []) {
    if (stops === undefined || stops === null) return [];
    if (!Array.isArray(stops)) {
        throw createHttpError("stops must be an array", 400);
    }
    if (stops.length > 10) {
        throw createHttpError("A maximum of 10 intermediate stops is allowed", 400);
    }

    return stops.map((stop, idx) => {
        if (!stop || !String(stop.address || "").trim()) {
            throw createHttpError(`Stop #${idx + 1} must include a non-empty address`, 400);
        }
        const coords = validateLatLng(stop.latitude, stop.longitude, `Stop #${idx + 1}`);
        return {
            address: String(stop.address).trim(),
            latitude: coords.lat,
            longitude: coords.lng
        };
    });
}

function rayCastPointInRing(lat, lng, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const ptI = ring[i];
        const ptJ = ring[j];
        if (!ptI || !ptJ) continue;

        // GeoJSON ring points are [lng, lat]; also handle { lat, lng } objects cleanly
        const xi = Array.isArray(ptI) ? Number(ptI[0]) : Number(ptI.lng ?? ptI.longitude);
        const yi = Array.isArray(ptI) ? Number(ptI[1]) : Number(ptI.lat ?? ptI.latitude);
        const xj = Array.isArray(ptJ) ? Number(ptJ[0]) : Number(ptJ.lng ?? ptJ.longitude);
        const yj = Array.isArray(ptJ) ? Number(ptJ[1]) : Number(ptJ.lat ?? ptJ.latitude);
        if (![xi, yi, xj, yj].every(Number.isFinite)) continue;

        const intersect = ((yi > lat) !== (yj > lat))
            && (lng < ((xj - xi) * (lat - yi)) / ((yj - yi) || 1e-12) + xi);
        if (intersect) inside = !inside;
    }
    return inside;
}

function isPointInOperationalZone(lat, lng, polygonCoordinates) {
    if (!polygonCoordinates || typeof polygonCoordinates !== "object") return false;

    if (polygonCoordinates.type === "circle") {
        const cLat = Number(polygonCoordinates.center_lat);
        const cLng = Number(polygonCoordinates.center_lng);
        const radiusKm = Number(polygonCoordinates.radius_km);
        if (![cLat, cLng, radiusKm].every(Number.isFinite) || radiusKm <= 0) return false;
        return haversineKm(lat, lng, cLat, cLng) <= radiusKm;
    }

    if (polygonCoordinates.type === "Polygon" && Array.isArray(polygonCoordinates.coordinates) && polygonCoordinates.coordinates[0]) {
        return rayCastPointInRing(lat, lng, polygonCoordinates.coordinates[0]);
    }

    if (Array.isArray(polygonCoordinates) && polygonCoordinates.length >= 3) {
        const ring = Array.isArray(polygonCoordinates[0]) && Array.isArray(polygonCoordinates[0][0])
            ? polygonCoordinates[0]
            : polygonCoordinates;
        return rayCastPointInRing(lat, lng, ring);
    }

    return false;
}

function resolveValidatedCabRoute({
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
        if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 2000) {
            throw createHttpError("estimated_distance_km must be a positive number up to 2000 km for Cab rides", 400);
        }
        if (geodesicKm >= 2 && parsed < geodesicKm * 0.7) {
            throw createHttpError(
                `estimated_distance_km (${parsed} km) is implausibly lower than straight-line route distance (${geodesicKm} km)`,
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
        durationMins = Math.max(5, Math.round(distanceKm * 2.5));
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

function isHourInNightWindow(date = new Date(), startHour = 22, endHour = 5) {
    const h = date.getHours();
    const s = Number(startHour);
    const e = Number(endHour);
    if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || s > 23 || e < 0 || e > 23 || s === e) {
        return false;
    }
    if (s > e) {
        return h >= s || h < e;
    }
    return h >= s && h < e;
}

function calculateCabFareBreakdown({
    rule,
    pricingSource = "vehicle_default",
    zone = null,
    vehicleTypeCode,
    distanceKm,
    durationMins,
    surgeMultiplier = 1.0,
    isNightWindow = false,
    minAcceptAmount = 0,
    minBidBelowZonePercent = 0
}) {
    if (!rule) {
        throw createHttpError(`Cab fare configuration is missing for vehicle "${vehicleTypeCode}"`, 400);
    }

    const baseFare = round2(rule.base_fare || 0);
    const minDistanceKm = round2(rule.min_distance_km || 0);
    const minFare = round2(rule.min_fare || 0);
    const perKmRate = round2(rule.per_km_rate || 0);
    const perMinRate = round2(rule.per_minute_rate ?? rule.in_transit_per_min_charge ?? 0);
    const waitingPerMin = round2(rule.waiting_charge_per_min || 0);
    const nightSurcharge = isNightWindow ? round2(rule.night_surcharge_flat || 0) : 0;

    const extraDistanceKm = round2(Math.max(0, Number(distanceKm) - minDistanceKm));
    const distanceCharge = round2(extraDistanceKm * perKmRate);
    const durationCharge = round2(Math.max(0, Number(durationMins)) * perMinRate);
    const rawSubtotal = round2(baseFare + distanceCharge + durationCharge);
    const minFareApplied = rawSubtotal < minFare;
    const subtotalBeforeNight = round2(Math.max(minFare, rawSubtotal));
    const preSurgeTotal = round2(subtotalBeforeNight + nightSurcharge);

    const appliedSurge = round2(Math.max(1, Number(surgeMultiplier || 1)));
    const recommendedFare = round2(preSurgeTotal * appliedSurge);
    const surgeSurcharge = round2(recommendedFare - preSurgeTotal);

    const clampedPct = Math.min(Math.max(Number(minBidBelowZonePercent || 0), 0), 100);
    const pctFloor = round2(recommendedFare * (1 - clampedPct / 100));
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
        waiting_charge_per_min: waitingPerMin,
        distance_charge: distanceCharge,
        duration_charge: durationCharge,
        min_fare_applied: minFareApplied,
        night_surcharge_applied: nightSurcharge,
        surge_multiplier: appliedSurge,
        surge_surcharge: surgeSurcharge,
        recommended_fare: recommendedFare,
        min_allowed_bid_fare: minAllowedBidFare
    };
}

module.exports = {
    round2,
    normalizeVehicleCode,
    haversineKm,
    validateLatLng,
    validateAndNormalizeStops,
    isPointInOperationalZone,
    resolveValidatedCabRoute,
    isHourInNightWindow,
    calculateCabFareBreakdown
};
