const CabModel = require("../models/cab.model");
const ParcelModel = require("../models/parcel.model");
const identityDb = require("../config/identityDb");
const paymentDb = require("../config/paymentDb");
const SettlementService = require("../services/settlement.service");
const { requireRideSettings } = require("../utils/rideSettings");
const { normalizeVehicleCode } = require("../services/cabPricing.service");
const {
    resolveRequiredParcelWeightKg,
    checkVehicleEligibilityForParcel,
    resolveValidatedParcelRoute,
    calculateParcelFareBreakdown,
    isHourInNightWindow,
    isValidCloudinaryPodUrl,
    VALID_DELIVERY_MODES,
    assertNoProhibitedKeywords
} = require("../services/parcelPricing.service");
const { notifyRideLifecycle } = require("../utils/notificationBridge");
const { createHttpError, isValidUuid, normalizeUuid } = require("../utils/validation");
const { success, error } = require("../utils/response");

async function resolveParcelPricingRule(vehicleTypeCode, pickupLat, pickupLng, client) {
    const code = normalizeVehicleCode(vehicleTypeCode);
    const zone = await CabModel.resolvePickupZone(pickupLat, pickupLng, client);

    if (zone) {
        const zoneOverride = await ParcelModel.findZoneFareOverride(zone.id, code, client);
        if (zoneOverride) {
            const globalRule = await ParcelModel.findAnyVehicleFare(code, client);
            return { zone, rule: zoneOverride, globalRule, pricingSource: "zone" };
        }
    }

    const globalVehicleFare = await ParcelModel.findActiveVehicleFare(code, client);
    if (globalVehicleFare) {
        return { zone, rule: globalVehicleFare, globalRule: globalVehicleFare, pricingSource: "vehicle_default" };
    }

    return { zone, rule: null, globalRule: null, pricingSource: null };
}

async function computeParcelEstimateInternal({
    vehicleTypeCode,
    pickupLat,
    pickupLng,
    destLat,
    destLng,
    stops = [],
    estimatedDistanceKm = null,
    estimatedDurationMins = null,
    weightTier = "small_5kg",
    weightKg = null,
    deliveryMode = "to_door",
    isFragile = false,
    declaredValue = 0,
    insuranceRequested = false,
    receiverPays = false,
    requireRule = true,
    client
}) {
    const cleanCode = normalizeVehicleCode(vehicleTypeCode);
    if (!cleanCode) {
        throw createHttpError("vehicle_type_code is required", 400);
    }

    const [vt, parcelSettings, rideTiming] = await Promise.all([
        identityDb.findVehicleTypeByCode(cleanCode),
        ParcelModel.getSettings(client),
        requireRideSettings()
    ]);

    if (!vt || !vt.is_active) {
        throw createHttpError(`Vehicle type "${cleanCode}" is unknown or inactive`, 400);
    }

    const cleanMode = String(deliveryMode || "to_door").trim().toLowerCase();
    if (!VALID_DELIVERY_MODES.has(cleanMode)) {
        throw createHttpError("delivery_mode must be 'to_door' or 'to_building'", 400);
    }

    if (Boolean(receiverPays) && parcelSettings.receiver_pays_enabled === false) {
        throw createHttpError("Receiver-pays (COD) option is currently disabled", 400);
    }

    const weightInfo = resolveRequiredParcelWeightKg({
        weightTierCode: weightTier,
        weightKg,
        parcelSettings
    });

    const routeInfo = resolveValidatedParcelRoute({
        pickupLat,
        pickupLng,
        destLat,
        destLng,
        stops,
        clientDistanceKm: estimatedDistanceKm,
        clientDurationMins: estimatedDurationMins
    });

    const { zone, rule, globalRule, pricingSource } = await resolveParcelPricingRule(
        vt.code,
        routeInfo.pickup.lat,
        routeInfo.pickup.lng,
        client
    );

    const eligibility = checkVehicleEligibilityForParcel({
        vehicleType: vt,
        parcelSettings,
        parcelVehicleFare: globalRule || rule,
        requiredCapacityKg: weightInfo.requiredCapacityKg
    });
    if (!eligibility.eligible) {
        throw createHttpError(eligibility.reason, 400);
    }

    if (!rule) {
        if (requireRule) {
            throw createHttpError(
                `Parcel fare pricing is not configured for vehicle category "${vt.code}". Configure it in Admin Dashboard -> Parcel Settings.`,
                400
            );
        }
        return {
            vt,
            routeInfo,
            zone,
            parcelSettings,
            rideTiming,
            weightInfo,
            eligibility,
            breakdown: null
        };
    }

    const isNightWindow = Boolean(
        parcelSettings.night_surcharge_enabled
        && isHourInNightWindow(new Date(), parcelSettings.night_start_hour, parcelSettings.night_end_hour)
    );

    const parsedDeclared = declaredValue != null && declaredValue !== "" ? Number(declaredValue) : 0;
    if (!Number.isFinite(parsedDeclared) || parsedDeclared < 0) {
        throw createHttpError("declared_value must be a non-negative number", 400);
    }
    if (parcelSettings.max_declared_value > 0 && parsedDeclared > parcelSettings.max_declared_value) {
        throw createHttpError(`declared_value cannot exceed Rs ${parcelSettings.max_declared_value}`, 400);
    }

    const breakdown = calculateParcelFareBreakdown({
        rule,
        pricingSource,
        zone,
        vehicleTypeCode: vt.code,
        distanceKm: routeInfo.distance_km,
        durationMins: routeInfo.duration_mins,
        tierConfig: weightInfo.tierConfig,
        deliveryMode: cleanMode,
        isFragile: Boolean(isFragile),
        declaredValue: parsedDeclared,
        insuranceRequested: Boolean(insuranceRequested),
        receiverPays: Boolean(receiverPays),
        parcelSettings,
        isNightWindow,
        minAcceptAmount: rideTiming.minAcceptAmount
    });

    return {
        vt,
        routeInfo,
        zone,
        parcelSettings,
        rideTiming,
        weightInfo,
        eligibility,
        breakdown
    };
}

function sanitizeRideForDriver(ride) {
    if (!ride) return ride;
    const { ride_start_otp, ...safe } = ride;
    return safe;
}

const ParcelController = {
    // --- Admin Operational Zones (shares operational_zones polygons cleanly) ---
    async adminListZones(req, res) {
        try {
            await CabModel.ensureTables();
            await ParcelModel.ensureTables();
            const zones = await CabModel.listZones({ activeOnly: false });
            return success(res, "Parcel operational zones retrieved", zones);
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

    // --- Admin Global Parcel Vehicle Fares ---
    async adminListFares(req, res) {
        try {
            await ParcelModel.ensureTables();
            const fares = await ParcelModel.listVehicleFares();
            return success(res, "Parcel vehicle fares retrieved", fares);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminUpsertFare(req, res) {
        try {
            await ParcelModel.ensureTables();
            const code = normalizeVehicleCode(req.params.vehicleCode || req.body?.vehicle_type_code);
            if (!code) return error(res, "vehicle_type_code is required", 400);

            const vt = await identityDb.findVehicleTypeByCode(code);
            if (!vt) return error(res, `Unknown vehicle_type_code "${code}"`, 400);

            const saved = await ParcelModel.upsertVehicleFare(vt.code, req.body || {});
            return success(res, "Parcel vehicle fare saved", saved);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminDeleteFare(req, res) {
        try {
            await ParcelModel.ensureTables();
            await ParcelModel.deleteVehicleFare(req.params.vehicleCode);
            return success(res, "Parcel vehicle fare deleted");
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // --- Admin Parcel Zone Fare Overrides ---
    async adminListZoneFares(req, res) {
        try {
            await ParcelModel.ensureTables();
            const overrides = await ParcelModel.listZoneFares();
            return success(res, "Parcel zone fare overrides retrieved", overrides);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminUpsertZoneFare(req, res) {
        try {
            await ParcelModel.ensureTables();
            const code = normalizeVehicleCode(req.body?.vehicle_type_code);
            if (!code) return error(res, "vehicle_type_code is required", 400);

            const vt = await identityDb.findVehicleTypeByCode(code);
            if (!vt) return error(res, `Unknown vehicle_type_code "${code}"`, 400);

            const saved = await ParcelModel.upsertZoneFare({ ...(req.body || {}), vehicle_type_code: vt.code });
            return success(res, "Parcel zone fare override saved", saved);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminDeleteZoneFare(req, res) {
        try {
            await ParcelModel.ensureTables();
            await ParcelModel.deleteZoneFare(req.params.id);
            return success(res, "Parcel zone fare override deleted");
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // --- Admin Parcel Settings ---
    async adminGetSettings(req, res) {
        try {
            await ParcelModel.ensureTables();
            const settings = await ParcelModel.getSettings();
            return success(res, "Parcel settings retrieved", settings);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async adminUpdateSettings(req, res) {
        try {
            await ParcelModel.ensureTables();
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
            const saved = await ParcelModel.upsertSettings(patch);
            return success(res, "Parcel settings saved", saved);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // --- Client / Passenger Parcel Discovery & Estimation ---
    async listActiveZonesAndConfig(req, res) {
        try {
            await CabModel.ensureTables();
            await ParcelModel.ensureTables();
            const [zones, settings, vehicleFares] = await Promise.all([
                CabModel.listZones({ activeOnly: true }),
                ParcelModel.getSettings(),
                ParcelModel.listVehicleFares()
            ]);

            return success(res, "Parcel zones and configuration retrieved", {
                zones,
                service_enabled: settings.service_enabled,
                bidding_enabled: settings.bidding_enabled,
                receiver_pays_enabled: settings.receiver_pays_enabled,
                pickup_otp_required: settings.pickup_otp_required,
                delivery_otp_required: settings.delivery_otp_required,
                pod_photo_required: settings.pod_photo_required,
                allowed_vehicle_codes: settings.allowed_vehicle_codes,
                weight_tiers: (settings.weight_tiers || []).filter((t) => t.is_active !== false),
                delivery_modes: [
                    { code: "to_door", label: "To Door", fee: settings.to_door_fee },
                    { code: "to_building", label: "To Building / Gate", fee: settings.to_building_fee }
                ],
                fragile_surcharge: settings.fragile_surcharge,
                insurance_percent: settings.insurance_percent,
                max_declared_value: settings.max_declared_value,
                cod_fee: settings.cod_fee,
                vehicle_fares: vehicleFares.filter((f) => f.is_active !== false)
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async estimateFare(req, res) {
        try {
            await CabModel.ensureTables();
            await ParcelModel.ensureTables();

            const parcelSettings = await ParcelModel.getSettings();
            if (!parcelSettings.service_enabled) {
                return error(res, "Parcel service is currently disabled", 400);
            }

            const body = req.body || {};
            if (body.item_category) {
                assertNoProhibitedKeywords(body.item_category, "item_category");
            }
            const result = await computeParcelEstimateInternal({
                vehicleTypeCode: body.vehicle_type_code,
                pickupLat: body.pickup_latitude,
                pickupLng: body.pickup_longitude,
                destLat: body.destination_latitude,
                destLng: body.destination_longitude,
                stops: body.stops || [],
                estimatedDistanceKm: body.estimated_distance_km,
                estimatedDurationMins: body.estimated_duration_mins,
                weightTier: body.weight_tier || "small_5kg",
                weightKg: body.weight_kg,
                deliveryMode: body.delivery_mode || "to_door",
                isFragile: Boolean(body.is_fragile),
                declaredValue: body.declared_value ?? 0,
                insuranceRequested: Boolean(body.insurance_requested),
                receiverPays: Boolean(body.receiver_pays),
                requireRule: true
            });

            return success(res, "Parcel fare estimate calculated", {
                ...result.breakdown,
                distance_source: result.routeInfo.distance_source,
                geodesic_km: result.routeInfo.geodesic_km,
                max_vehicle_weight_kg: result.eligibility.maxWeightKg,
                bidding_enabled: result.parcelSettings.bidding_enabled
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // --- Driver Delivery Failure, Retry & Return-to-Sender Endpoints ---
    async markDeliveryFailed(req, res) {
        try {
            await ParcelModel.ensureTables();
            const rideId = normalizeUuid(req.params.rideId);
            if (!isValidUuid(rideId)) return error(res, "Valid ride ID UUID is required", 400);

            const { reason, schedule_retry = false, next_retry_at = null } = req.body || {};
            const result = await ParcelModel.markDeliveryFailed(rideId, req.user.id, {
                reason,
                schedule_retry,
                next_retry_at
            });

            const safeRide = sanitizeRideForDriver(result.ride);
            const safeParcel = ParcelModel.sanitizeParcelDetailsForViewer(result.parcel, { isAssignedDriver: true });

            notifyRideLifecycle({
                eventType: "parcel_delivery_failed",
                rideId,
                passengerUserId: result.ride.passenger_user_id,
                driverUserId: result.ride.driver_user_id,
                payload: { ride: safeRide, parcel_details: safeParcel }
            });

            return success(res, "Parcel delivery marked as failed", {
                ride: safeRide,
                parcel_details: safeParcel
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async retryDelivery(req, res) {
        try {
            await ParcelModel.ensureTables();
            const rideId = normalizeUuid(req.params.rideId);
            if (!isValidUuid(rideId)) return error(res, "Valid ride ID UUID is required", 400);

            const result = await ParcelModel.retryDelivery(rideId, req.user.id);
            const isPassenger = normalizeUuid(result.ride.passenger_user_id) === normalizeUuid(req.user.id);
            const safeRide = isPassenger ? result.ride : sanitizeRideForDriver(result.ride);
            const safeParcel = ParcelModel.sanitizeParcelDetailsForViewer(result.parcel, {
                isPassenger,
                isAssignedDriver: !isPassenger
            });

            notifyRideLifecycle({
                eventType: "parcel_retry_started",
                rideId,
                passengerUserId: result.ride.passenger_user_id,
                driverUserId: result.ride.driver_user_id,
                payload: {
                    ride: sanitizeRideForDriver(result.ride),
                    parcel_details: ParcelModel.sanitizeParcelDetailsForViewer(result.parcel, { isAssignedDriver: true })
                }
            });

            return success(res, "Parcel redelivery attempt started", {
                ride: safeRide,
                parcel_details: safeParcel,
                retry_fee_added: result.retry_fee_added
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async initiateReturnToSender(req, res) {
        try {
            await ParcelModel.ensureTables();
            const rideId = normalizeUuid(req.params.rideId);
            if (!isValidUuid(rideId)) return error(res, "Valid ride ID UUID is required", 400);

            const { reason } = req.body || {};
            const result = await ParcelModel.initiateReturnToSender(rideId, req.user.id, { reason });
            const isPassenger = normalizeUuid(result.ride.passenger_user_id) === normalizeUuid(req.user.id);
            const safeRide = isPassenger ? result.ride : sanitizeRideForDriver(result.ride);
            const safeParcel = ParcelModel.sanitizeParcelDetailsForViewer(result.parcel, {
                isPassenger,
                isAssignedDriver: !isPassenger
            });

            // Never emit return_otp to driver over Socket.IO
            notifyRideLifecycle({
                eventType: "parcel_return_initiated",
                rideId,
                passengerUserId: result.ride.passenger_user_id,
                driverUserId: result.ride.driver_user_id,
                payload: {
                    ride: sanitizeRideForDriver(result.ride),
                    parcel_details: ParcelModel.sanitizeParcelDetailsForViewer(result.parcel, { isAssignedDriver: true })
                }
            });

            return success(res, "Return-to-Sender initiated", {
                ride: safeRide,
                parcel_details: safeParcel,
                return_fare: result.return_fare
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    async completeReturnToSender(req, res) {
        try {
            await ParcelModel.ensureTables();
            const rideId = normalizeUuid(req.params.rideId);
            if (!isValidUuid(rideId)) return error(res, "Valid ride ID UUID is required", 400);

            const {
                return_otp,
                proof_of_delivery_photo,
                return_confirmed_to,
                delivery_notes
            } = req.body || {};

            if (proof_of_delivery_photo && !isValidCloudinaryPodUrl(proof_of_delivery_photo)) {
                return error(res, "proof_of_delivery_photo must be a valid HTTPS Cloudinary URL from /api/v1/media/upload", 400);
            }

            const result = await ParcelModel.completeReturnToSender(rideId, req.user.id, {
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
                console.warn(`Immediate subscription booking consumption deferred for RTS ride ${rideId}:`, consumeErr.message);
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
            const safeParcel = ParcelModel.sanitizeParcelDetailsForViewer(result.parcel, { isAssignedDriver: true });

            notifyRideLifecycle({
                eventType: "parcel_returned_to_sender",
                rideId,
                passengerUserId: result.ride.passenger_user_id,
                driverUserId: result.ride.driver_user_id,
                payload: {
                    ride: safeRide,
                    parcel_details: safeParcel,
                    settlement_status: settlementStatus
                }
            });

            return success(res, "Parcel returned to sender and order completed", {
                ride: safeRide,
                parcel_details: safeParcel,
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
    ParcelController,
    computeParcelEstimateInternal,
    resolveParcelPricingRule
};
