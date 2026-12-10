const db = require("../config/db");
const paymentDb = require("../config/paymentDb");
const RideModel = require("../models/ride.model");
const SettlementModel = require("../models/settlement.model");
const { isValidUuid, normalizeUuid } = require("../utils/validation");

let retryScheduleCallback = null;

function setRetryScheduler(fn) {
    retryScheduleCallback = typeof fn === "function" ? fn : null;
}

function createHttpError(message, statusCode = 400) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

const SettlementService = {
    setRetryScheduler,

    async executeSettlementForRide(rideId, { rideSnapshot = null, isManualRetry = false } = {}) {
        const normalizedRideId = normalizeUuid(rideId);
        if (!isValidUuid(normalizedRideId)) {
            throw createHttpError("Valid ride ID UUID is required", 400);
        }

        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");
            await SettlementModel.acquireRideSettlementLock(normalizedRideId, client);

            let ride = rideSnapshot;
            if (!ride) {
                const rideRes = await client.query("SELECT * FROM rides WHERE id = $1 LIMIT 1", [normalizedRideId]);
                ride = rideRes.rows[0] || null;
            }
            if (!ride) {
                throw createHttpError("Ride not found", 404);
            }
            if (ride.status !== "completed") {
                throw createHttpError(`Ride must be completed before settlement (current status: ${ride.status})`, 400);
            }
            if (!ride.driver_user_id) {
                throw createHttpError("Completed ride has no assigned driver", 400);
            }

            const existingRow = await SettlementModel.ensureAndLockRecord(ride, client);
            if (existingRow.status === "succeeded") {
                await client.query("COMMIT");
                return {
                    alreadySettled: true,
                    settlement: existingRow,
                    commissionCharged: Number(existingRow.commission_charged || 0),
                    loyaltyPointsAwarded: Number(existingRow.loyalty_points || 0),
                    subscriptionUsedIncremented: Boolean(existingRow.subscription_used)
                };
            }

            // Enforce max automatic attempts strictly (1 initial + 1 automatic retry)
            if (!isManualRetry && existingRow.attempt_count >= existingRow.max_auto_attempts) {
                await client.query("COMMIT");
                return {
                    skipped: true,
                    settlement: existingRow,
                    commissionCharged: Number(existingRow.commission_charged || 0),
                    loyaltyPointsAwarded: Number(existingRow.loyalty_points || 0),
                    subscriptionUsedIncremented: Boolean(existingRow.subscription_used)
                };
            }

            const nextAttemptCount = Number(existingRow.attempt_count || 0) + 1;
            const agreedFare = Number(ride.agreed_fare ?? ride.passenger_proposed_fare ?? existingRow.agreed_fare ?? 0);

            let subscriptionUsed = Boolean(existingRow.subscription_used);
            let commissionCharged = Number(existingRow.commission_charged || 0);
            let loyaltyAwarded = Boolean(existingRow.loyalty_awarded);
            let loyaltyPoints = Number(existingRow.loyalty_points || 0);

            try {
                const finResult = await paymentDb.settleCompletedRideFinancials({
                    driverUserId: ride.driver_user_id,
                    rideId: normalizedRideId,
                    agreedFare
                });
                subscriptionUsed = Boolean(finResult?.subscriptionUsedIncremented);
                commissionCharged = Number(finResult?.commissionCharged || 0);

                if (ride.passenger_user_id && !loyaltyAwarded) {
                    const loyaltyResult = await paymentDb.awardRideLoyaltyPoints({
                        customerUserId: ride.passenger_user_id,
                        rideId: normalizedRideId
                    });
                    loyaltyAwarded = Boolean(loyaltyResult?.awarded || loyaltyResult?.duplicate);
                    loyaltyPoints = Number(loyaltyResult?.points || 0);
                }

                const updated = await SettlementModel.markSucceeded(normalizedRideId, {
                    attemptCount: nextAttemptCount,
                    subscriptionUsed,
                    commissionCharged,
                    loyaltyAwarded,
                    loyaltyPoints
                }, client);

                await client.query("COMMIT");
                return {
                    alreadySettled: false,
                    settlement: updated,
                    commissionCharged,
                    loyaltyPointsAwarded: loyaltyAwarded ? loyaltyPoints : 0,
                    subscriptionUsedIncremented: subscriptionUsed
                };
            } catch (settleErr) {
                const updatedFailure = await SettlementModel.markFailure(normalizedRideId, {
                    attemptCount: nextAttemptCount,
                    maxAutoAttempts: Number(existingRow.max_auto_attempts || 2),
                    isManualRetry,
                    errorMessage: settleErr.message,
                    subscriptionUsed,
                    commissionCharged,
                    loyaltyAwarded,
                    loyaltyPoints
                }, client);

                await client.query("COMMIT");

                if (updatedFailure && updatedFailure.status === "retry_scheduled" && retryScheduleCallback) {
                    retryScheduleCallback(5100);
                }

                return {
                    failed: true,
                    error: settleErr,
                    settlement: updatedFailure,
                    commissionCharged,
                    loyaltyPointsAwarded: loyaltyAwarded ? loyaltyPoints : 0,
                    subscriptionUsedIncremented: subscriptionUsed
                };
            }
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    },

    async processRideCompletionSettlement(ride) {
        const result = await this.executeSettlementForRide(ride.id, {
            rideSnapshot: ride,
            isManualRetry: false
        });
        if (result.failed) {
            console.warn(
                `Ride settlement attempt 1 failed for ride ${ride.id} (status=${result.settlement?.status}):`,
                result.error?.message
            );
        }
        return result;
    },

    async processDueAutomaticRetries({ limit = 10 } = {}) {
        const dueRideIds = await SettlementModel.findDueRetryRideIds(limit);
        const processed = [];
        for (const rideId of dueRideIds) {
            try {
                const res = await this.executeSettlementForRide(rideId, { isManualRetry: false });
                if (res.failed) {
                    console.warn(
                        `Ride settlement automatic retry failed for ride ${rideId} (status=${res.settlement?.status}):`,
                        res.error?.message
                    );
                }
                processed.push({ rideId, status: res.settlement?.status });
            } catch (err) {
                console.warn(`Unexpected error processing due retry for ride ${rideId}:`, err.message);
            }
        }
        return processed;
    },

    async retrySettlementByAdmin(rideId) {
        const normalizedRideId = normalizeUuid(rideId);
        if (!isValidUuid(normalizedRideId)) {
            throw createHttpError("Valid ride ID UUID is required", 400);
        }
        const ride = await RideModel.findById(normalizedRideId);
        if (!ride) {
            throw createHttpError("Ride not found", 404);
        }
        return this.executeSettlementForRide(normalizedRideId, {
            rideSnapshot: ride,
            isManualRetry: true
        });
    }
};

module.exports = SettlementService;
