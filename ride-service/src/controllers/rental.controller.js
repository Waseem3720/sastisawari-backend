const RentalModel = require("../models/rental.model");
const identityDb = require("../config/identityDb");
const { requireRideSettings } = require("../utils/rideSettings");
const { normalizeVehicleCode } = require("../services/cabPricing.service");
const {
    validateAndNormalizeRentalInput,
    calculateRentalFareBreakdown,
    validateLatLng,
    validateAndNormalizeStops
} = require("../services/rentalPricing.service");
const { createHttpError } = require("../utils/validation");
const { success, error } = require("../utils/response");

async function computeRentalEstimateInternal({
    packageId,
    vehicleTypeCode = null,
    bookedHours = null,
    withDriver = true,
    pickupLat = null,
    pickupLng = null,
    destLat = null,
    destLng = null,
    destinationAddress = null,
    stops = [],
    scheduledPickupAt = null
}) {
    if (!packageId) {
        throw createHttpError("package_id is required inside vertical_data for Rental bookings", 400);
    }

    const pkg = await RentalModel.findPackageById(packageId);
    if (!pkg) {
        throw createHttpError("Rental package not found", 404);
    }

    const [vt, rentalSettings, rideTiming] = await Promise.all([
        identityDb.findVehicleTypeByCode(pkg.vehicle_type_code),
        RentalModel.getSettings(),
        requireRideSettings()
    ]);

    if (!vt || !vt.is_active) {
        throw createHttpError(`Vehicle type "${pkg.vehicle_type_code}" is unknown or inactive`, 400);
    }

    const normalizedInput = validateAndNormalizeRentalInput({
        pkg,
        bookedHours,
        withDriver,
        rentalSettings,
        vehicleTypeCode,
        destinationAddress,
        scheduledPickupAt
    });

    let pickup = null;
    if (pickupLat != null && pickupLng != null) {
        pickup = validateLatLng(pickupLat, pickupLng, "Pickup");
    }
    let destination = { lat: null, lng: null };
    if (destLat != null || destLng != null) {
        destination = validateLatLng(destLat, destLng, "Destination");
    }
    const normalizedStops = validateAndNormalizeStops(stops);

    const breakdown = calculateRentalFareBreakdown({
        pkg,
        bookedHours: normalizedInput.booked_hours,
        withDriver: normalizedInput.with_driver,
        rentalSettings,
        minAcceptAmount: rideTiming.minAcceptAmount
    });

    return {
        vt,
        pkg,
        rentalSettings,
        rideTiming,
        normalizedInput,
        routeInfo: { pickup, destination, stops: normalizedStops },
        breakdown
    };
}

const RentalController = {
    // --- Admin Package CRUD (SQL rental_packages) ---
    async adminListPackages(req, res) {
        try {
            const vehicleCode = req.query?.vehicle_type_code ? normalizeVehicleCode(req.query.vehicle_type_code) : null;
            const packages = await RentalModel.listPackages({ activeOnly: false, vehicleTypeCode: vehicleCode });
            return success(res, "Rental packages retrieved", packages);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminCreatePackage(req, res) {
        try {
            const body = req.body || {};
            const vehicleCode = normalizeVehicleCode(body.vehicle_type_code ?? body.vehicleType);
            if (!vehicleCode) return error(res, "vehicle_type_code is required", 400);

            const vt = await identityDb.findVehicleTypeByCode(vehicleCode);
            if (!vt) return error(res, `Unknown vehicle_type_code "${vehicleCode}"`, 400);

            const created = await RentalModel.createPackage({
                ...body,
                vehicle_type_code: vt.code
            });
            return success(res, "Rental package created", created, 201);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminUpdatePackage(req, res) {
        try {
            const body = req.body || {};
            const patch = { ...body };
            if (body.vehicle_type_code !== undefined || body.vehicleType !== undefined) {
                const vehicleCode = normalizeVehicleCode(body.vehicle_type_code ?? body.vehicleType);
                if (!vehicleCode) return error(res, "vehicle_type_code cannot be empty", 400);
                const vt = await identityDb.findVehicleTypeByCode(vehicleCode);
                if (!vt) return error(res, `Unknown vehicle_type_code "${vehicleCode}"`, 400);
                patch.vehicle_type_code = vt.code;
            }
            const updated = await RentalModel.updatePackage(req.params.id, patch);
            return success(res, "Rental package updated", updated);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminDeletePackage(req, res) {
        try {
            await RentalModel.deletePackage(req.params.id);
            return success(res, "Rental package deleted");
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // --- Admin Settings ---
    async adminGetSettings(req, res) {
        try {
            const settings = await RentalModel.getSettings();
            return success(res, "Rental settings retrieved", settings);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminUpdateSettings(req, res) {
        try {
            const body = req.body || {};
            const patch = { ...body };
            if (Array.isArray(body.allowed_vehicle_codes)) {
                const validCodes = [];
                for (const code of body.allowed_vehicle_codes) {
                    const clean = normalizeVehicleCode(code);
                    if (!clean || validCodes.includes(clean)) continue;
                    const vt = await identityDb.findVehicleTypeByCode(clean);
                    if (vt) {
                        validCodes.push(normalizeVehicleCode(vt.code));
                    }
                }
                if (validCodes.length === 0) {
                    return error(res, "Select at least one active vehicle category from Vehicle Types", 400);
                }
                patch.allowed_vehicle_codes = validCodes;
            }
            const saved = await RentalModel.upsertSettings(patch);
            return success(res, "Rental settings saved", saved);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // --- Client / Passenger Package Discovery & Fare Estimation ---
    async listActivePackagesAndConfig(req, res) {
        try {
            const requestedCode = req.query?.vehicle_type_code ? normalizeVehicleCode(req.query.vehicle_type_code) : null;
            const [settings, packages] = await Promise.all([
                RentalModel.getSettings(),
                RentalModel.listPackages({ activeOnly: true, vehicleTypeCode: requestedCode })
            ]);

            const allowed = Array.isArray(settings.allowed_vehicle_codes)
                ? settings.allowed_vehicle_codes.map(normalizeVehicleCode).filter(Boolean)
                : [];
            const filteredPackages = allowed.length > 0
                ? packages.filter((p) => allowed.includes(normalizeVehicleCode(p.vehicle_type_code)))
                : packages;

            return success(res, "Rental packages and configuration retrieved", {
                service_enabled: settings.service_enabled,
                bidding_enabled: settings.bidding_enabled,
                min_booked_hours: settings.min_booked_hours,
                max_booked_hours: settings.max_booked_hours,
                overtime_grace_minutes: settings.overtime_grace_minutes,
                allow_with_driver: settings.allow_with_driver,
                allow_self_drive: settings.allow_self_drive,
                require_destination_address: settings.require_destination_address,
                cancellation_free_window_mins: settings.cancellation_free_window_mins,
                advance_booking_min_minutes: settings.advance_booking_min_minutes,
                allowed_vehicle_codes: settings.allowed_vehicle_codes,
                packages: filteredPackages
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async estimateFare(req, res) {
        try {
            const settings = await RentalModel.getSettings();
            if (!settings.service_enabled) {
                return error(res, "Rental service is currently disabled", 400);
            }

            const body = req.body || {};
            const result = await computeRentalEstimateInternal({
                packageId: body.package_id,
                vehicleTypeCode: body.vehicle_type_code,
                bookedHours: body.booked_hours,
                withDriver: body.with_driver,
                pickupLat: body.pickup_latitude,
                pickupLng: body.pickup_longitude,
                destLat: body.destination_latitude,
                destLng: body.destination_longitude,
                destinationAddress: body.destination_address,
                stops: body.stops || [],
                scheduledPickupAt: body.scheduled_pickup_at
            });

            return success(res, "Rental fare estimate calculated", result.breakdown);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    }
};

module.exports = {
    RentalController,
    computeRentalEstimateInternal
};
