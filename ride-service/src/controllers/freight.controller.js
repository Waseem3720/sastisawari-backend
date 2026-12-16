const CabModel = require("../models/cab.model");
const FreightModel = require("../models/freight.model");
const identityDb = require("../config/identityDb");
const paymentDb = require("../config/paymentDb");
const SettlementService = require("../services/settlement.service");
const { requireRideSettings } = require("../utils/rideSettings");
const { normalizeVehicleCode } = require("../services/cabPricing.service");
const {
    VALID_FREIGHT_CATEGORIES,
    canonicalizeFreightCategory,
    resolveFreightCategoryAndCode,
    checkVehicleEligibilityForFreight,
    resolveValidatedFreightRoute,
    calculateFreightFareBreakdown,
    isHourInNightWindow,
    isValidCloudinaryFreightUrl,
    assertNoProhibitedKeywords
} = require("../services/freightPricing.service");
const { notifyRideLifecycle } = require("../utils/notificationBridge");
const { createHttpError, isValidUuid, normalizeUuid } = require("../utils/validation");
const { success, error } = require("../utils/response");

async function resolveFreightPricingRule(vehicleTypeCode, categoryEnum, pickupLat, pickupLng, client) {
    const code = normalizeVehicleCode(vehicleTypeCode);
    const zone = await CabModel.resolvePickupZone(pickupLat, pickupLng, client);

    if (zone) {
        const zoneOverride = await FreightModel.findZoneFareOverride(zone.id, code || categoryEnum, client);
        if (zoneOverride) {
            const globalRule = await FreightModel.findAnyVehicleFare(code || categoryEnum, client);
            return { zone, rule: zoneOverride, globalRule, pricingSource: "zone" };
        }
    }

    const globalVehicleFare = await FreightModel.findActiveVehicleFare(code || categoryEnum, client);
    if (globalVehicleFare) {
        return { zone, rule: globalVehicleFare, globalRule: globalVehicleFare, pricingSource: "vehicle_default" };
    }

    return { zone, rule: null, globalRule: null, pricingSource: null };
}

async function computeFreightEstimateInternal({
    vehicleTypeCode = null,
    vehicleCategory = null,
    pickupLat,
    pickupLng,
    destLat,
    destLng,
    stops = [],
    estimatedDistanceKm = null,
    estimatedDurationMins = null,
    loadersCount = 0,
    closedBodyRequired = false,
    passengerAssistRide = false,
    weightKg = null,
    dimensionsCm = null,
    isFragile = false,
    declaredValue = 0,
    insuranceRequested = false,
    receiverPays = false,
    requireRule = true,
    client
}) {
    const [freightSettings, rideTiming] = await Promise.all([
        FreightModel.getSettings(client),
        requireRideSettings()
    ]);

    if (freightSettings.service_enabled === false) {
        throw createHttpError("Freight service is currently disabled", 400);
    }

    const resolvedVehicle = resolveFreightCategoryAndCode({
        vehicleTypeCode,
        vehicleCategory,
        freightSettings
    });

    const vt = await identityDb.findVehicleTypeByCode(resolvedVehicle.vehicleTypeCode).catch(() => null);
    if (vt && vt.is_active === false) {
        throw createHttpError(`Vehicle type "${vt.code}" is inactive`, 400);
    }

    const maxLoaders = Number(freightSettings.max_loaders ?? 4);
    const parsedLoaders = Number(loadersCount || 0);
    if (!Number.isInteger(parsedLoaders) || parsedLoaders < 0 || parsedLoaders > maxLoaders) {
        throw createHttpError(`loaders_count must be an integer between 0 and ${maxLoaders}`, 400);
    }

    if (Boolean(receiverPays) && freightSettings.receiver_pays_enabled === false) {
        throw createHttpError("Receiver-pays (COD) option is currently disabled for Freight", 400);
    }

    let parsedWeight = null;
    if (weightKg !== undefined && weightKg !== null && String(weightKg).trim() !== "") {
        const w = Number(weightKg);
        if (!Number.isFinite(w) || w <= 0) {
            throw createHttpError("weight_kg must be a positive number", 400);
        }
        parsedWeight = w;
    }

    let volumeCbm = null;
    if (dimensionsCm && String(dimensionsCm).trim()) {
        const parts = String(dimensionsCm).trim().replace(/cm$/i, "").split(/[xX*]/).map((n) => Number(n.trim()));
        if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n) || n <= 0)) {
            throw createHttpError("dimensions_cm must be formatted like '120x80x90'", 400);
        }
        volumeCbm = Number(((parts[0] * parts[1] * parts[2]) / 1000000).toFixed(4));
    }

    const parsedDeclared = declaredValue != null && declaredValue !== "" ? Number(declaredValue) : 0;
    if (!Number.isFinite(parsedDeclared) || parsedDeclared < 0) {
        throw createHttpError("declared_value must be a non-negative number", 400);
    }
    if (freightSettings.max_declared_value > 0 && parsedDeclared > freightSettings.max_declared_value) {
        throw createHttpError(`declared_value cannot exceed Rs ${freightSettings.max_declared_value}`, 400);
    }

    const routeInfo = resolveValidatedFreightRoute({
        pickupLat,
        pickupLng,
        destLat,
        destLng,
        stops,
        clientDistanceKm: estimatedDistanceKm,
        clientDurationMins: estimatedDurationMins
    });

    const { zone, rule, globalRule, pricingSource } = await resolveFreightPricingRule(
        resolvedVehicle.vehicleTypeCode,
        resolvedVehicle.vehicleCategoryEnum,
        routeInfo.pickup.lat,
        routeInfo.pickup.lng,
        client
    );

    const eligibility = checkVehicleEligibilityForFreight({
        vehicleType: vt,
        vehicleCategoryEnum: resolvedVehicle.vehicleCategoryEnum,
        vehicleTypeCode: resolvedVehicle.vehicleTypeCode,
        freightSettings,
        freightVehicleFare: globalRule || rule,
        weightKg: parsedWeight,
        volumeCbm
    });
    if (!eligibility.eligible) {
        throw createHttpError(eligibility.reason, 400);
    }

    if (!rule) {
        if (requireRule) {
            throw createHttpError(
                `Freight fare pricing is not configured for "${resolvedVehicle.vehicleTypeCode}". Configure it in Admin Dashboard -> Freight Settings.`,
                400
            );
        }
        return {
            vt,
            resolvedVehicle,
            routeInfo,
            zone,
            freightSettings,
            rideTiming,
            eligibility,
            breakdown: null
        };
    }

    const isNightWindow = Boolean(
        freightSettings.night_surcharge_enabled
        && isHourInNightWindow(new Date(), freightSettings.night_start_hour, freightSettings.night_end_hour)
    );

    const breakdown = calculateFreightFareBreakdown({
        rule,
        pricingSource,
        zone,
        vehicleTypeCode: resolvedVehicle.vehicleTypeCode,
        vehicleCategoryEnum: resolvedVehicle.vehicleCategoryEnum,
        distanceKm: routeInfo.distance_km,
        durationMins: routeInfo.duration_mins,
        stopsCount: routeInfo.stops.length,
        loadersCount: parsedLoaders,
        closedBodyRequired: Boolean(closedBodyRequired) || resolvedVehicle.vehicleCategoryEnum === "closed_truck",
        passengerAssistRide: Boolean(passengerAssistRide),
        isFragile: Boolean(isFragile),
        declaredValue: parsedDeclared,
        insuranceRequested: Boolean(insuranceRequested),
        receiverPays: Boolean(receiverPays),
        isNightWindow,
        freightSettings
    });

    return {
        vt,
        resolvedVehicle,
        routeInfo,
        zone,
        freightSettings,
        rideTiming,
        eligibility,
        breakdown
    };
}

function sanitizeRideForDriver(ride) {
    if (!ride) return ride;
    const { ride_start_otp, ...safe } = ride;
    return safe;
}

const FreightController = {
    // --- Admin Operational Zones ---
    async adminListZones(req, res) {
        try {
            await CabModel.ensureTables();
            await FreightModel.ensureTables();
            const zones = await CabModel.listZones({ activeOnly: false });
            return success(res, "Freight operational zones retrieved", zones);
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

    // --- Admin Freight Vehicle Fares ---
    async adminListFares(req, res) {
        try {
            await FreightModel.ensureTables();
            const fares = await FreightModel.listVehicleFares();
            return success(res, "Freight vehicle fares retrieved", fares);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminUpsertFare(req, res) {
        try {
            await FreightModel.ensureTables();
            const code = normalizeVehicleCode(req.params.vehicleCode || req.body?.vehicle_type_code);
            if (!code) return error(res, "vehicle_type_code is required", 400);

            const isCanonical = VALID_FREIGHT_CATEGORIES.has(code) || Boolean(canonicalizeFreightCategory(code));
            if (!isCanonical) {
                const vt = await identityDb.findVehicleTypeByCode(code);
                if (!vt) return error(res, `Unknown vehicle_type_code "${code}"`, 400);
            }

            const saved = await FreightModel.upsertVehicleFare(code, req.body || {});
            return success(res, "Freight vehicle fare saved", saved);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminDeleteFare(req, res) {
        try {
            await FreightModel.ensureTables();
            await FreightModel.deleteVehicleFare(req.params.vehicleCode);
            return success(res, "Freight vehicle fare deleted");
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // --- Admin Freight Zone Overrides ---
    async adminListZoneFares(req, res) {
        try {
            await FreightModel.ensureTables();
            const zoneFares = await FreightModel.listZoneFares();
            return success(res, "Freight zone fare overrides retrieved", zoneFares);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminUpsertZoneFare(req, res) {
        try {
            await FreightModel.ensureTables();
            const body = req.body || {};
            const code = normalizeVehicleCode(body.vehicle_type_code);
            if (!code) return error(res, "vehicle_type_code is required", 400);

            const isCanonical = VALID_FREIGHT_CATEGORIES.has(code) || Boolean(canonicalizeFreightCategory(code));
            if (!isCanonical) {
                const vt = await identityDb.findVehicleTypeByCode(code);
                if (!vt) return error(res, `Unknown vehicle_type_code "${code}"`, 400);
            }

            const saved = await FreightModel.upsertZoneFare({ ...body, vehicle_type_code: code });
            return success(res, "Freight zone fare override saved", saved);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminDeleteZoneFare(req, res) {
        try {
            await FreightModel.ensureTables();
            await FreightModel.deleteZoneFare(req.params.id);
            return success(res, "Freight zone fare override deleted");
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // --- Admin Freight Settings ---
    async adminGetSettings(req, res) {
        try {
            await FreightModel.ensureTables();
            const settings = await FreightModel.getSettings();
            return success(res, "Freight settings retrieved", settings);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminUpdateSettings(req, res) {
        try {
            await FreightModel.ensureTables();
            const updated = await FreightModel.updateSettings(req.body || {});
            return success(res, "Freight settings updated", updated);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // --- Public / Authenticated Client Discovery & Quotes ---
    async listActiveZonesAndConfig(req, res) {
        try {
            await CabModel.ensureTables();
            await FreightModel.ensureTables();
            const [zones, settings, vehicleFares] = await Promise.all([
                CabModel.listZones({ activeOnly: true }),
                FreightModel.getSettings(),
                FreightModel.listVehicleFares()
            ]);
            return success(res, "Active Freight configuration retrieved", {
                service_enabled: settings.service_enabled,
                bidding_enabled: settings.bidding_enabled,
                fixed_price_auto_accept: settings.fixed_price_auto_accept,
                receiver_pays_enabled: settings.receiver_pays_enabled,
                max_loaders: settings.max_loaders,
                loader_rate_per_person: settings.loader_rate_per_person,
                closed_body_surcharge: settings.closed_body_surcharge,
                passenger_assist_fee: settings.passenger_assist_fee,
                extra_stop_fee: settings.extra_stop_fee,
                waiting_free_minutes: settings.waiting_free_minutes,
                waiting_charge_per_min: settings.waiting_charge_per_min,
                allowed_vehicle_codes: settings.allowed_vehicle_codes,
                pickup_otp_required: settings.pickup_otp_required,
                pickup_photo_required: settings.pickup_photo_required,
                delivery_otp_required: settings.delivery_otp_required,
                pod_photo_required: settings.pod_photo_required,
                vehicle_fares: vehicleFares.filter((f) => f.is_active !== false),
                zones
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async estimateFare(req, res) {
        try {
            await CabModel.ensureTables();
            await FreightModel.ensureTables();
            const body = req.body || {};
            if (body.cargo_description) assertNoProhibitedKeywords(body.cargo_description, "cargo_description");
            if (body.cargo_type) assertNoProhibitedKeywords(body.cargo_type, "cargo_type");

            const result = await computeFreightEstimateInternal({
                vehicleTypeCode: body.vehicle_type_code,
                vehicleCategory: body.vehicle_category,
                pickupLat: body.pickup_latitude,
                pickupLng: body.pickup_longitude,
                destLat: body.destination_latitude,
                destLng: body.destination_longitude,
                stops: body.stops || [],
                estimatedDistanceKm: body.estimated_distance_km,
                estimatedDurationMins: body.estimated_duration_mins,
                loadersCount: body.loaders_count ?? 0,
                closedBodyRequired: Boolean(body.closed_body_required),
                passengerAssistRide: Boolean(body.passenger_assist_ride),
                weightKg: body.weight_kg,
                dimensionsCm: body.dimensions_cm,
                isFragile: Boolean(body.is_fragile),
                declaredValue: body.declared_value ?? 0,
                insuranceRequested: Boolean(body.insurance_requested),
                receiverPays: Boolean(body.receiver_pays),
                requireRule: true
            });

            return success(res, "Freight fare estimate calculated", {
                ...result.breakdown,
                distance_source: result.routeInfo.distance_source,
                geodesic_km: result.routeInfo.geodesic_km,
                max_vehicle_weight_kg: result.eligibility.maxWeightKg,
                max_vehicle_volume_cbm: result.eligibility.maxVolumeCbm,
                bidding_enabled: result.freightSettings.bidding_enabled
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // --- Failed Delivery, Retry & Return-to-Origin Lifecycle ---
    async markDeliveryFailed(req, res) {
        try {
            const rideId = normalizeUuid(req.params.rideId);
            if (!isValidUuid(rideId)) return error(res, "Valid ride ID UUID is required", 400);
            await FreightModel.ensureTables();

            const { reason, schedule_retry = false, next_retry_at = null } = req.body || {};
            const result = await FreightModel.markDeliveryFailed(rideId, req.user.id, {
                reason,
                schedule_retry,
                next_retry_at
            });

            const safeRide = sanitizeRideForDriver(result.ride);
            const safeFreight = FreightModel.sanitizeFreightDetailsForViewer(result.freight, { isAssignedDriver: true });

            notifyRideLifecycle({
                eventType: "freight_delivery_failed",
                rideId,
                passengerUserId: result.ride.passenger_user_id,
                driverUserId: result.ride.driver_user_id,
                payload: { ride: safeRide, freight_details: safeFreight }
            });

            return success(res, "Freight delivery marked as failed", {
                ride: safeRide,
                freight_details: safeFreight
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async retryDelivery(req, res) {
        try {
            const rideId = normalizeUuid(req.params.rideId);
            if (!isValidUuid(rideId)) return error(res, "Valid ride ID UUID is required", 400);
            await FreightModel.ensureTables();

            const result = await FreightModel.retryDelivery(rideId, req.user.id);
            const isPassenger = normalizeUuid(result.ride.passenger_user_id) === normalizeUuid(req.user.id);
            const safeRide = isPassenger ? result.ride : sanitizeRideForDriver(result.ride);
            const safeFreight = FreightModel.sanitizeFreightDetailsForViewer(result.freight, {
                isPassenger,
                isAssignedDriver: !isPassenger
            });

            notifyRideLifecycle({
                eventType: "freight_retry_started",
                rideId,
                passengerUserId: result.ride.passenger_user_id,
                driverUserId: result.ride.driver_user_id,
                payload: {
                    ride: sanitizeRideForDriver(result.ride),
                    freight_details: FreightModel.sanitizeFreightDetailsForViewer(result.freight, { isAssignedDriver: true })
                }
            });

            return success(res, "Freight redelivery attempt started", {
                ride: safeRide,
                freight_details: safeFreight,
                retry_fee_added: result.retry_fee_added
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async initiateReturnToOrigin(req, res) {
        try {
            const rideId = normalizeUuid(req.params.rideId);
            if (!isValidUuid(rideId)) return error(res, "Valid ride ID UUID is required", 400);
            await FreightModel.ensureTables();

            const { reason } = req.body || {};
            const result = await FreightModel.initiateReturnToOrigin(rideId, req.user.id, { reason });
            const isPassenger = normalizeUuid(result.ride.passenger_user_id) === normalizeUuid(req.user.id);
            const safeRide = isPassenger ? result.ride : sanitizeRideForDriver(result.ride);
            const safeFreight = FreightModel.sanitizeFreightDetailsForViewer(result.freight, {
                isPassenger,
                isAssignedDriver: !isPassenger
            });

            notifyRideLifecycle({
                eventType: "freight_return_initiated",
                rideId,
                passengerUserId: result.ride.passenger_user_id,
                driverUserId: result.ride.driver_user_id,
                payload: {
                    ride: sanitizeRideForDriver(result.ride),
                    freight_details: FreightModel.sanitizeFreightDetailsForViewer(result.freight, { isAssignedDriver: true })
                }
            });

            return success(res, "Return-to-Origin initiated", {
                ride: safeRide,
                freight_details: safeFreight,
                return_fare: result.return_fare
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async completeReturnToSender(req, res) {
        try {
            const rideId = normalizeUuid(req.params.rideId);
            if (!isValidUuid(rideId)) return error(res, "Valid ride ID UUID is required", 400);
            await FreightModel.ensureTables();

            const {
                return_otp,
                proof_of_delivery_photo,
                return_confirmed_to,
                delivery_notes
            } = req.body || {};

            if (proof_of_delivery_photo && !isValidCloudinaryFreightUrl(proof_of_delivery_photo)) {
                return error(res, "proof_of_delivery_photo must be a valid HTTPS Cloudinary URL from /api/v1/media/upload", 400);
            }

            const result = await FreightModel.completeReturnToSender(rideId, req.user.id, {
                return_otp,
                proof_of_delivery_photo,
                return_confirmed_to,
                delivery_notes
            });

            try {
                await paymentDb.consumeRideSubscriptionBooking({
                    driverUserId: normalizeUuid(req.user.id),
                    rideId
                });
            } catch (consumeErr) {
                console.warn(`Immediate subscription booking consumption deferred for Freight RTO ride ${rideId}:`, consumeErr.message);
            }

            let loyaltyPointsAwarded = 0;
            let commissionCharged = 0;
            let settlementStatus = "pending";
            try {
                const settlementResult = await SettlementService.processRideCompletionSettlement(result.ride);
                commissionCharged = Number(settlementResult.commissionCharged || 0);
                loyaltyPointsAwarded = Number(settlementResult.loyaltyPointsAwarded || 0);
                settlementStatus = settlementResult.settlement?.status || (settlementResult.failed ? "retry_scheduled" : "succeeded");
            } catch {
                settlementStatus = "failed";
            }

            const safeRide = sanitizeRideForDriver(result.ride);
            const safeFreight = FreightModel.sanitizeFreightDetailsForViewer(result.freight, { isAssignedDriver: true });

            notifyRideLifecycle({
                eventType: "freight_returned_to_origin",
                rideId,
                passengerUserId: result.ride.passenger_user_id,
                driverUserId: result.ride.driver_user_id,
                payload: {
                    ride: safeRide,
                    freight_details: safeFreight,
                    settlement_status: settlementStatus
                }
            });

            return success(res, "Freight cargo returned to origin and order completed", {
                ride: safeRide,
                freight_details: safeFreight,
                loyalty_points_awarded: loyaltyPointsAwarded,
                commission_charged: commissionCharged,
                settlement_status: settlementStatus
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    }
};

module.exports = {
    FreightController,
    computeFreightEstimateInternal,
    resolveFreightPricingRule
};
