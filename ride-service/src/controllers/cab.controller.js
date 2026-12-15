const CabModel = require("../models/cab.model");
const ServiceModel = require("../models/service.model");
const identityDb = require("../config/identityDb");
const { requireRideSettings } = require("../utils/rideSettings");
const {
    normalizeVehicleCode,
    resolveValidatedCabRoute,
    isHourInNightWindow,
    calculateCabFareBreakdown
} = require("../services/cabPricing.service");
const { createHttpError } = require("../utils/validation");
const { success, error } = require("../utils/response");

async function resolveCabPricingRule(vehicleTypeCode, pickupLat, pickupLng, client) {
    const code = normalizeVehicleCode(vehicleTypeCode);
    const zone = await CabModel.resolvePickupZone(pickupLat, pickupLng, client);

    if (zone) {
        const zoneOverride = await CabModel.findZoneFareOverride(zone.id, code, client);
        if (zoneOverride) {
            return { zone, rule: zoneOverride, pricingSource: "zone" };
        }
    }

    const globalVehicleFare = await CabModel.findActiveVehicleFare(code, client);
    if (globalVehicleFare) {
        return { zone, rule: globalVehicleFare, pricingSource: "vehicle_default" };
    }

    return { zone, rule: null, pricingSource: null };
}

async function computeCabEstimateInternal({
    vehicleTypeCode,
    pickupLat,
    pickupLng,
    destLat,
    destLng,
    stops = [],
    estimatedDistanceKm = null,
    estimatedDurationMins = null,
    requireRule = true,
    client
}) {
    const cleanCode = normalizeVehicleCode(vehicleTypeCode);
    if (!cleanCode) {
        throw createHttpError("vehicle_type_code is required", 400);
    }

    const vt = await identityDb.findVehicleTypeByCode(cleanCode);
    if (!vt || !vt.is_active) {
        throw createHttpError(`Vehicle type "${cleanCode}" is unknown or inactive`, 400);
    }

    const routeInfo = resolveValidatedCabRoute({
        pickupLat,
        pickupLng,
        destLat,
        destLng,
        stops,
        clientDistanceKm: estimatedDistanceKm,
        clientDurationMins: estimatedDurationMins
    });

    const [{ zone, rule, pricingSource }, surgeRule, rideTiming] = await Promise.all([
        resolveCabPricingRule(vt.code, routeInfo.pickup.lat, routeInfo.pickup.lng, client),
        CabModel.getSurgeRules(client),
        requireRideSettings()
    ]);

    if (!rule) {
        if (requireRule) {
            throw createHttpError(
                `Cab fare pricing is not configured for vehicle category "${vt.code}". Configure it in Admin Dashboard -> Cab Settings.`,
                400
            );
        }
        return {
            vt,
            routeInfo,
            zone,
            breakdown: null,
            surgeMultiplier: 1.0,
            rideTiming
        };
    }

    const surgeMultiplier = await CabModel.computeDemandSurgeMultiplier({ zoneId: zone?.id || null, surgeRule }, client);
    const isNightWindow = Boolean(
        surgeRule.night_surcharge_enabled
        && isHourInNightWindow(new Date(), surgeRule.night_start_hour, surgeRule.night_end_hour)
    );

    const breakdown = calculateCabFareBreakdown({
        rule,
        pricingSource,
        zone,
        vehicleTypeCode: vt.code,
        distanceKm: routeInfo.distance_km,
        durationMins: routeInfo.duration_mins,
        surgeMultiplier,
        isNightWindow,
        minAcceptAmount: rideTiming.minAcceptAmount,
        minBidBelowZonePercent: rideTiming.minBidBelowZonePercent
    });

    return {
        vt,
        routeInfo,
        zone,
        breakdown,
        surgeMultiplier,
        rideTiming
    };
}

const CabController = {
    // --- Admin Operational Zones ---
    async adminListZones(req, res) {
        try {
            await CabModel.ensureTables();
            const zones = await CabModel.listZones({ activeOnly: false });
            return success(res, "Cab operational zones retrieved", zones);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminCreateZone(req, res) {
        try {
            await CabModel.ensureTables();
            const zone = await CabModel.createZone(req.body || {});
            return success(res, "Operational zone created", zone, 201);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminUpdateZone(req, res) {
        try {
            await CabModel.ensureTables();
            const zone = await CabModel.updateZone(req.params.id, req.body || {});
            return success(res, "Operational zone updated", zone);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminDeleteZone(req, res) {
        try {
            await CabModel.ensureTables();
            await CabModel.deleteZone(req.params.id);
            return success(res, "Operational zone deleted");
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // --- Admin Vehicle Fares ---
    async adminListFares(req, res) {
        try {
            await CabModel.ensureTables();
            const fares = await CabModel.listVehicleFares();
            return success(res, "Cab vehicle fares retrieved", fares);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminUpsertFare(req, res) {
        try {
            await CabModel.ensureTables();
            const code = normalizeVehicleCode(req.params.vehicleCode || req.body?.vehicle_type_code);
            if (!code) {
                return error(res, "vehicle_type_code is required", 400);
            }
            const vt = await identityDb.findVehicleTypeByCode(code);
            if (!vt) {
                return error(res, `Unknown vehicle_type_code "${code}"`, 400);
            }
            const saved = await CabModel.upsertVehicleFare(vt.code, req.body || {});
            return success(res, "Cab vehicle fare saved", saved);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminDeleteFare(req, res) {
        try {
            await CabModel.ensureTables();
            await CabModel.deleteVehicleFare(req.params.vehicleCode);
            return success(res, "Cab vehicle fare deleted");
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // --- Admin Zone Fare Overrides ---
    async adminListZoneFares(req, res) {
        try {
            await CabModel.ensureTables();
            const overrides = await CabModel.listZoneFares();
            return success(res, "Cab zone fare overrides retrieved", overrides);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminUpsertZoneFare(req, res) {
        try {
            await CabModel.ensureTables();
            const code = normalizeVehicleCode(req.body?.vehicle_type_code);
            if (!code) {
                return error(res, "vehicle_type_code is required", 400);
            }
            const vt = await identityDb.findVehicleTypeByCode(code);
            if (!vt) {
                return error(res, `Unknown vehicle_type_code "${code}"`, 400);
            }
            const saved = await CabModel.upsertZoneFare({ ...(req.body || {}), vehicle_type_code: vt.code });
            return success(res, "Cab zone fare override saved", saved);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminDeleteZoneFare(req, res) {
        try {
            await CabModel.ensureTables();
            await CabModel.deleteZoneFare(req.params.id);
            return success(res, "Cab zone fare override deleted");
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // --- Admin Cab Settings (Surge + Night Policy + Service Toggle) ---
    async adminGetSettings(req, res) {
        try {
            await CabModel.ensureTables();
            const [surge, svcRow] = await Promise.all([
                CabModel.getSurgeRules(),
                ServiceModel.getService("svc-cab")
            ]);
            return success(res, "Cab settings retrieved", {
                ...surge,
                service_enabled: svcRow ? svcRow.status !== false : true,
                bidding_enabled: svcRow ? svcRow.bidStatus !== false : true
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminUpdateSettings(req, res) {
        try {
            await CabModel.ensureTables();
            const body = req.body || {};
            const savedSurge = await CabModel.upsertSurgeRules(body);

            if (body.service_enabled !== undefined || body.bidding_enabled !== undefined) {
                await ServiceModel.ensureDefaultServices();
                const svcPatch = {};
                if (body.service_enabled !== undefined) svcPatch.status = Boolean(body.service_enabled);
                if (body.bidding_enabled !== undefined) svcPatch.bidStatus = Boolean(body.bidding_enabled);
                await ServiceModel.updateService("svc-cab", svcPatch);
            }

            const svcRow = await ServiceModel.getService("svc-cab");
            return success(res, "Cab settings saved", {
                ...savedSurge,
                service_enabled: svcRow ? svcRow.status !== false : true,
                bidding_enabled: svcRow ? svcRow.bidStatus !== false : true
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // --- Client / Passenger Endpoints ---
    async listActiveZones(req, res) {
        try {
            await CabModel.ensureTables();
            const zones = await CabModel.listZones({ activeOnly: true });
            return success(res, "Active Cab zones retrieved", zones);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async estimateFare(req, res) {
        try {
            await CabModel.ensureTables();
            const serviceRow = await ServiceModel.findRowByIdentifier("svc-cab").catch(() => null);
            if (serviceRow?.data?.status === false) {
                return error(res, "Cab service is currently disabled", 400);
            }

            const body = req.body || {};
            const result = await computeCabEstimateInternal({
                vehicleTypeCode: body.vehicle_type_code,
                pickupLat: body.pickup_latitude,
                pickupLng: body.pickup_longitude,
                destLat: body.destination_latitude,
                destLng: body.destination_longitude,
                stops: body.stops || [],
                estimatedDistanceKm: body.estimated_distance_km,
                estimatedDurationMins: body.estimated_duration_mins,
                requireRule: true
            });

            return success(res, "Cab fare estimate calculated", {
                ...result.breakdown,
                distance_source: result.routeInfo.distance_source,
                geodesic_km: result.routeInfo.geodesic_km
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    }
};

module.exports = {
    CabController,
    computeCabEstimateInternal,
    resolveCabPricingRule
};
