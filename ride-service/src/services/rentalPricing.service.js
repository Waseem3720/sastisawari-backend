const { createHttpError } = require("../utils/validation");
const {
    round2,
    normalizeVehicleCode,
    validateLatLng,
    validateAndNormalizeStops
} = require("./cabPricing.service");

function assertValidRentalVehicleAllowed(vehicleTypeCode, rentalSettings) {
    const cleanCode = normalizeVehicleCode(vehicleTypeCode);
    if (!cleanCode) {
        throw createHttpError("vehicle_type_code is required", 400);
    }

    const allowed = Array.isArray(rentalSettings?.allowed_vehicle_codes)
        ? rentalSettings.allowed_vehicle_codes.map(normalizeVehicleCode).filter(Boolean)
        : [];
    if (allowed.length > 0 && !allowed.includes(cleanCode)) {
        throw createHttpError(`Vehicle category "${cleanCode}" is not enabled for Rental bookings`, 400);
    }
    return cleanCode;
}

function validateAndNormalizeRentalInput({
    pkg,
    bookedHours = null,
    withDriver = true,
    rentalSettings,
    vehicleTypeCode = null,
    destinationAddress = null,
    scheduledPickupAt = null
}) {
    if (!pkg || pkg.is_active === false) {
        throw createHttpError("Selected rental package is inactive or unavailable", 400);
    }

    const pkgVehicleCode = normalizeVehicleCode(pkg.vehicle_type_code);
    if (vehicleTypeCode) {
        const cleanReqVehicle = normalizeVehicleCode(vehicleTypeCode);
        if (cleanReqVehicle && cleanReqVehicle !== pkgVehicleCode) {
            throw createHttpError(
                `Requested vehicle (${cleanReqVehicle}) does not match selected package vehicle (${pkgVehicleCode})`,
                400
            );
        }
    }

    assertValidRentalVehicleAllowed(pkgVehicleCode, rentalSettings);

    if (rentalSettings?.require_destination_address && (!destinationAddress || !String(destinationAddress).trim())) {
        throw createHttpError("destination_address is required for Rental bookings", 400);
    }

    if (scheduledPickupAt && Number(rentalSettings?.advance_booking_min_minutes || 0) > 0) {
        const minTs = Date.now() + Number(rentalSettings.advance_booking_min_minutes) * 60000;
        if (new Date(scheduledPickupAt).getTime() < minTs) {
            throw createHttpError(
                `Scheduled Rental bookings require at least ${rentalSettings.advance_booking_min_minutes} minutes advance notice`,
                400
            );
        }
    }

    const minHours = Number(rentalSettings?.min_booked_hours || 1);
    const maxHours = Number(rentalSettings?.max_booked_hours || 720);
    const rawHours = bookedHours !== undefined && bookedHours !== null && String(bookedHours).trim() !== ""
        ? Number(bookedHours)
        : Number(pkg.included_hours);

    if (!Number.isInteger(rawHours) || rawHours < minHours || rawHours > maxHours) {
        throw createHttpError(
            `booked_hours must be a whole number between ${minHours} and ${maxHours} hours`,
            400
        );
    }
    if (rawHours < Number(pkg.included_hours)) {
        throw createHttpError(
            `booked_hours (${rawHours}) cannot be less than package included hours (${pkg.included_hours})`,
            400
        );
    }

    const wantDriver = withDriver === undefined || withDriver === null ? true : Boolean(withDriver);
    if (wantDriver) {
        if (rentalSettings && rentalSettings.allow_with_driver === false) {
            throw createHttpError("Chauffeur (with_driver) Rental bookings are currently disabled", 400);
        }
        if (pkg.with_driver_available === false) {
            throw createHttpError("Selected Rental package does not support with-driver bookings", 400);
        }
    } else {
        if (!rentalSettings || rentalSettings.allow_self_drive !== true) {
            throw createHttpError("Self-drive Rental bookings are currently disabled", 400);
        }
        if (pkg.self_drive_available !== true) {
            throw createHttpError("Selected Rental package does not support self-drive bookings", 400);
        }
    }

    return {
        package_id: pkg.id,
        vehicle_type_code: pkgVehicleCode,
        booked_hours: rawHours,
        with_driver: wantDriver
    };
}

function calculateRentalFareBreakdown({
    pkg,
    bookedHours,
    withDriver = true,
    rentalSettings,
    minAcceptAmount = 0,
    minBidBelowPercent = null
}) {
    if (!pkg) {
        throw createHttpError("Rental package is required for fare calculation", 400);
    }

    const baseFare = round2(pkg.base_fare || 0);
    const includedHours = Number(pkg.included_hours || 1);
    const includedDistanceKm = Number(pkg.included_distance_km || 0);
    const extraKmFare = round2(pkg.extra_km_fare || 0);
    const extraHourFare = round2(pkg.extra_hour_fare || 0);

    const effectiveHours = Number(bookedHours ?? includedHours);
    const extraBookedHours = Math.max(0, effectiveHours - includedHours);
    const prebookedExtraHoursCharge = round2(extraBookedHours * extraHourFare);
    const recommendedFare = round2(baseFare + prebookedExtraHoursCharge);

    const effectiveDiscountPct = Math.min(
        Math.max(
            Number(minBidBelowPercent != null ? minBidBelowPercent : (rentalSettings?.default_min_bid_below_percent ?? 0)),
            0
        ),
        100
    );
    const pctFloor = round2(recommendedFare * (1 - effectiveDiscountPct / 100));
    const minAllowedBidFare = round2(Math.max(Number(minAcceptAmount || 0), pctFloor));

    return {
        package_id: pkg.id,
        package_title: pkg.title,
        vehicle_type_code: normalizeVehicleCode(pkg.vehicle_type_code),
        with_driver: Boolean(withDriver),
        booked_hours: effectiveHours,
        included_hours: includedHours,
        included_distance_km: includedDistanceKm,
        base_fare: baseFare,
        extra_booked_hours: extraBookedHours,
        prebooked_extra_hours_charge: prebookedExtraHoursCharge,
        extra_hour_fare: extraHourFare,
        extra_km_fare: extraKmFare,
        recommended_fare: recommendedFare,
        min_allowed_bid_fare: minAllowedBidFare,
        bidding_enabled: Boolean(rentalSettings?.bidding_enabled)
    };
}

function calculateRentalCompletionUsage({
    ride,
    rentalDetails,
    actualDistanceKm = null,
    actualDurationMins = null,
    rentalSettings
}) {
    let rawElapsedHours = 0;
    if (actualDurationMins !== undefined && actualDurationMins !== null && String(actualDurationMins).trim() !== "") {
        const mins = Number(actualDurationMins);
        if (!Number.isFinite(mins) || mins < 0) {
            throw createHttpError("actual_duration_mins must be a non-negative number", 400);
        }
        rawElapsedHours = mins / 60;
    } else if (ride?.started_at) {
        const startedMs = new Date(ride.started_at).getTime();
        if (!Number.isNaN(startedMs)) {
            rawElapsedHours = Math.max(0, (Date.now() - startedMs) / 3600000);
        }
    } else if (ride?.actual_duration_mins != null) {
        rawElapsedHours = Number(ride.actual_duration_mins) / 60;
    }
    const elapsedHours = round2(rawElapsedHours);

    let elapsedDistanceKm = 0;
    if (actualDistanceKm !== undefined && actualDistanceKm !== null && String(actualDistanceKm).trim() !== "") {
        const km = Number(actualDistanceKm);
        if (!Number.isFinite(km) || km < 0) {
            throw createHttpError("actual_distance_km must be a non-negative number", 400);
        }
        elapsedDistanceKm = round2(km);
    } else if (ride?.actual_distance_km != null) {
        elapsedDistanceKm = round2(ride.actual_distance_km);
    } else if (ride?.estimated_distance_km != null) {
        elapsedDistanceKm = round2(ride.estimated_distance_km);
    }

    const bookedHours = Number(rentalDetails?.booked_hours || rentalDetails?.included_hours || 0);
    const includedHours = Number(rentalDetails?.included_hours || 0);
    const allowedHours = Math.max(bookedHours, includedHours);
    const graceHours = round2(Number(rentalSettings?.overtime_grace_minutes || 0) / 60);

    const overtimeHours = elapsedHours > allowedHours + graceHours
        ? round2(Math.max(0, elapsedHours - allowedHours))
        : 0;

    const includedDist = Number(rentalDetails?.included_distance_km || 0);
    const extraDistanceKm = includedDist > 0
        ? round2(Math.max(0, elapsedDistanceKm - includedDist))
        : 0;

    const extraHourRate = round2(rentalDetails?.extra_hour_fare || 0);
    const extraKmRate = round2(rentalDetails?.extra_km_fare || 0);
    const overtimeTimeCharge = round2(overtimeHours * extraHourRate);
    const extraDistanceCharge = round2(extraDistanceKm * extraKmRate);
    const overtimeSurcharge = round2(overtimeTimeCharge + extraDistanceCharge);

    return {
        elapsed_hours: elapsedHours,
        elapsed_distance_km: elapsedDistanceKm,
        overtime_hours: overtimeHours,
        extra_distance_km: extraDistanceKm,
        overtime_time_charge: overtimeTimeCharge,
        extra_distance_charge: extraDistanceCharge,
        overtime_surcharge: overtimeSurcharge
    };
}

module.exports = {
    assertValidRentalVehicleAllowed,
    validateAndNormalizeRentalInput,
    calculateRentalFareBreakdown,
    calculateRentalCompletionUsage,
    validateLatLng,
    validateAndNormalizeStops
};
