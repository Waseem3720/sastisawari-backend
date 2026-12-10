const db = require("../config/db");

// SastiSawari supports only the subscription-only business model.
// Per-ride commission is disabled: commission and hybrid models cannot be activated.
const SUPPORTED_BUSINESS_MODEL = "subscription_only";
const UNSUPPORTED_BUSINESS_MODEL_MESSAGE =
    "Unsupported business_model. SastiSawari supports only \"subscription_only\"; per-ride commission is disabled.";

let financialColsEnsured = false;
async function ensureFinancialColumns() {
    if (financialColsEnsured) return;
    financialColsEnsured = true;
    try {
        await db.query("ALTER TABLE platform_financial_settings ADD COLUMN IF NOT EXISTS commission_rate_percent NUMERIC(5, 2) DEFAULT 0.00");
        await db.query("ALTER TABLE platform_financial_settings ADD COLUMN IF NOT EXISTS driver_negative_threshold NUMERIC(10, 2) NOT NULL DEFAULT 1000.00");
        await db.query("ALTER TABLE platform_financial_settings ADD COLUMN IF NOT EXISTS passenger_negative_threshold NUMERIC(10, 2) NOT NULL DEFAULT 0.00");
    } catch {
        // Ignore if table not initialized yet
    }
}

function createFinancialError(message, statusCode = 400) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

function parseNonNegativeThreshold(value, fieldName) {
    if (value === undefined || value === null || value === "" || typeof value === "boolean") {
        throw createFinancialError(`${fieldName} must be a valid non-negative number`, 400);
    }
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0) {
        throw createFinancialError(`${fieldName} must be a finite non-negative number (>= 0)`, 400);
    }
    return Number(num.toFixed(2));
}

function normalizeBusinessModel(value) {
    if (value === undefined || value === null || value === "") {
        return undefined;
    }
    if (typeof value !== "string" || value.trim().toLowerCase() !== SUPPORTED_BUSINESS_MODEL) {
        throw createFinancialError(UNSUPPORTED_BUSINESS_MODEL_MESSAGE, 400);
    }
    return SUPPORTED_BUSINESS_MODEL;
}

function normalizeCommissionRate(value) {
    if (value === undefined || value === null || value === "") {
        return undefined;
    }
    const num = Number(value);
    if (typeof value === "boolean" || !Number.isFinite(num) || num < 0 || num > 100) {
        throw createFinancialError("commission_rate_percent must be a number between 0 and 100", 400);
    }
    if (num !== 0) {
        throw createFinancialError(
            "Per-ride commission is disabled: commission_rate_percent must be 0 under the subscription_only business model",
            400
        );
    }
    return 0;
}

// Existing rows may still hold a legacy model value. Reads always report the enforced model.
function withEffectiveBusinessModel(row) {
    if (!row) return row;
    return {
        ...row,
        stored_business_model: row.business_model ?? null,
        business_model: SUPPORTED_BUSINESS_MODEL
    };
}

async function reconcileWalletsWithAuthoritativeDrivers({
    client,
    verifiedDriverIds,
    driverThreshold,
    passengerThreshold
}) {
    if (!Array.isArray(verifiedDriverIds)) {
        throw createFinancialError(
            "Authoritative verified driver IDs are required before synchronizing wallet thresholds",
            503
        );
    }

    const driverLimit = parseNonNegativeThreshold(driverThreshold, "driver_negative_threshold");
    const passengerLimit = parseNonNegativeThreshold(passengerThreshold, "passenger_negative_threshold");

    // Lock and update all mismatched wallets in deterministic user_id ASC order matching MLM wallet-lock ordering
    const res = await client.query(
        `WITH target AS (
            SELECT w.id,
                   CASE
                       WHEN cardinality($1::uuid[]) > 0 AND w.user_id = ANY($1::uuid[]) THEN 'driver'::user_type_enum
                       ELSE 'passenger'::user_type_enum
                   END AS next_type,
                   CASE
                       WHEN cardinality($1::uuid[]) > 0 AND w.user_id = ANY($1::uuid[]) THEN $2::numeric(10, 2)
                       ELSE $3::numeric(10, 2)
                   END AS next_threshold
            FROM wallets w
            WHERE (
                cardinality($1::uuid[]) > 0
                AND w.user_id = ANY($1::uuid[])
                AND (w.user_type IS DISTINCT FROM 'driver' OR w.negative_threshold IS DISTINCT FROM $2::numeric(10, 2))
            ) OR (
                (cardinality($1::uuid[]) = 0 OR NOT (w.user_id = ANY($1::uuid[])))
                AND (w.user_type IS DISTINCT FROM 'passenger' OR w.negative_threshold IS DISTINCT FROM $3::numeric(10, 2))
            )
            ORDER BY w.user_id ASC
            FOR UPDATE OF w
        ),
        updated AS (
            UPDATE wallets w
            SET user_type = target.next_type,
                negative_threshold = target.next_threshold,
                updated_at = CURRENT_TIMESTAMP
            FROM target
            WHERE w.id = target.id
            RETURNING w.user_type
        )
        SELECT
            COUNT(*) FILTER (WHERE user_type = 'driver')::int AS driver_wallets_updated,
            COUNT(*) FILTER (WHERE user_type = 'passenger')::int AS passenger_wallets_updated
        FROM updated`,
        [verifiedDriverIds, driverLimit, passengerLimit]
    );

    const counts = res.rows[0] || {};
    return {
        driver_wallets_updated: Number(counts.driver_wallets_updated || 0),
        passenger_wallets_updated: Number(counts.passenger_wallets_updated || 0),
        driver_negative_threshold: driverLimit,
        passenger_negative_threshold: passengerLimit
    };
}

const SettingsModel = {
    async getFinancialSettings() {
        await ensureFinancialColumns();
        const res = await db.query("SELECT * FROM platform_financial_settings LIMIT 1");
        return withEffectiveBusinessModel(res.rows[0] || null);
    },

    async requireFinancialSettings() {
        const settings = await this.getFinancialSettings();
        if (!settings) {
            throw createFinancialError("Platform financial settings are not configured in Dashboard Settings.", 503);
        }
        return settings;
    },

    async getWalletNegativeThresholds(client = db, { forShare = false } = {}) {
        await ensureFinancialColumns();
        const lockClause = forShare ? " FOR SHARE" : "";
        const res = await client.query(
            `SELECT driver_negative_threshold, passenger_negative_threshold
             FROM platform_financial_settings
             LIMIT 1${lockClause}`
        );
        const row = res.rows[0];
        if (!row) {
            throw createFinancialError(
                "Platform financial settings are not configured in Dashboard Settings; cannot determine wallet threshold.",
                503
            );
        }

        const driverNum = Number(row.driver_negative_threshold);
        const passengerNum = Number(row.passenger_negative_threshold);
        if (!Number.isFinite(driverNum) || driverNum < 0 || !Number.isFinite(passengerNum) || passengerNum < 0) {
            throw createFinancialError(
                "Wallet negative thresholds are invalid in platform financial settings.",
                503
            );
        }

        return {
            driver_negative_threshold: Number(driverNum.toFixed(2)),
            passenger_negative_threshold: Number(passengerNum.toFixed(2))
        };
    },

    async updateFinancialSettings(data = {}, { verifiedDriverIds = null, getVerifiedDriverUserIds = null } = {}) {
        await ensureFinancialColumns();

        const hasDriverThreshold = Object.prototype.hasOwnProperty.call(data, "driver_negative_threshold")
            && data.driver_negative_threshold !== undefined
            && data.driver_negative_threshold !== null
            && data.driver_negative_threshold !== "";
        const hasPassengerThreshold = Object.prototype.hasOwnProperty.call(data, "passenger_negative_threshold")
            && data.passenger_negative_threshold !== undefined
            && data.passenger_negative_threshold !== null
            && data.passenger_negative_threshold !== "";

        const normalizedPayload = { ...data };
        if (hasDriverThreshold) {
            normalizedPayload.driver_negative_threshold = parseNonNegativeThreshold(
                data.driver_negative_threshold,
                "driver_negative_threshold"
            );
        }
        if (hasPassengerThreshold) {
            normalizedPayload.passenger_negative_threshold = parseNonNegativeThreshold(
                data.passenger_negative_threshold,
                "passenger_negative_threshold"
            );
        }

        const normalizedModel = normalizeBusinessModel(data.business_model);
        if (normalizedModel !== undefined) {
            normalizedPayload.business_model = normalizedModel;
        }
        const normalizedCommissionRate = normalizeCommissionRate(data.commission_rate_percent);
        if (normalizedCommissionRate !== undefined) {
            normalizedPayload.commission_rate_percent = normalizedCommissionRate;
        }

        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            const currentRes = await client.query("SELECT * FROM platform_financial_settings LIMIT 1 FOR UPDATE");
            const current = currentRes.rows[0] || null;

            const thresholdsActuallyChanged = !current
                ? (hasDriverThreshold || hasPassengerThreshold)
                : (
                    (hasDriverThreshold && normalizedPayload.driver_negative_threshold !== Number(current.driver_negative_threshold))
                    || (hasPassengerThreshold && normalizedPayload.passenger_negative_threshold !== Number(current.passenger_negative_threshold))
                );

            let resolvedDriverIds = verifiedDriverIds;
            if (thresholdsActuallyChanged && !Array.isArray(resolvedDriverIds)) {
                if (typeof getVerifiedDriverUserIds === "function") {
                    resolvedDriverIds = await getVerifiedDriverUserIds();
                } else {
                    throw createFinancialError(
                        "Authoritative driver verification status from Identity DB is required to synchronize wallet thresholds.",
                        503
                    );
                }
            }

            let savedRow;

            if (!current) {
                const allowed = [
                    "business_model",
                    "commission_rate_percent",
                    "cancellation_charge_type",
                    "cancellation_charge_value",
                    "cancellation_charge_status",
                    "min_deposit_amount",
                    "min_withdrawal_amount",
                    "driver_negative_threshold",
                    "passenger_negative_threshold",
                    "loyalty_points_per_ride",
                    "loyalty_conversion_rate",
                    "min_redeemable_points"
                ];
                // A new settings row is always created under the enforced model.
                normalizedPayload.business_model = SUPPORTED_BUSINESS_MODEL;
                const keys = allowed.filter(
                    (key) => normalizedPayload[key] !== undefined && normalizedPayload[key] !== null && normalizedPayload[key] !== ""
                );
                if (!keys.length) {
                    throw createFinancialError("No financial settings fields provided", 400);
                }
                const cols = keys.join(", ");
                const placeholders = keys.map((_, index) => `$${index + 1}`).join(", ");
                const values = keys.map((key) => normalizedPayload[key]);
                const insertRes = await client.query(
                    `INSERT INTO platform_financial_settings (${cols}) VALUES (${placeholders}) RETURNING *`,
                    values
                );
                savedRow = insertRes.rows[0];
            } else {
                const updateRes = await client.query(
                    `UPDATE platform_financial_settings
                     SET business_model = $2,
                         commission_rate_percent = COALESCE($3, 0),
                         cancellation_charge_type = COALESCE($4, cancellation_charge_type),
                         cancellation_charge_value = COALESCE($5, cancellation_charge_value),
                         cancellation_charge_status = COALESCE($6, cancellation_charge_status),
                         min_deposit_amount = COALESCE($7, min_deposit_amount),
                         min_withdrawal_amount = COALESCE($8, min_withdrawal_amount),
                         driver_negative_threshold = COALESCE($9, driver_negative_threshold),
                         passenger_negative_threshold = COALESCE($10, passenger_negative_threshold),
                         loyalty_points_per_ride = COALESCE($11, loyalty_points_per_ride),
                         loyalty_conversion_rate = COALESCE($12, loyalty_conversion_rate),
                         min_redeemable_points = COALESCE($13, min_redeemable_points),
                         updated_at = CURRENT_TIMESTAMP
                     WHERE id = $1
                     RETURNING *`,
                    [
                        current.id,
                        SUPPORTED_BUSINESS_MODEL,
                        normalizedPayload.commission_rate_percent ?? null,
                        normalizedPayload.cancellation_charge_type ?? null,
                        normalizedPayload.cancellation_charge_value ?? null,
                        normalizedPayload.cancellation_charge_status ?? null,
                        normalizedPayload.min_deposit_amount ?? null,
                        normalizedPayload.min_withdrawal_amount ?? null,
                        hasDriverThreshold ? normalizedPayload.driver_negative_threshold : null,
                        hasPassengerThreshold ? normalizedPayload.passenger_negative_threshold : null,
                        normalizedPayload.loyalty_points_per_ride ?? null,
                        normalizedPayload.loyalty_conversion_rate ?? null,
                        normalizedPayload.min_redeemable_points ?? null
                    ]
                );
                savedRow = updateRes.rows[0];
            }

            if (thresholdsActuallyChanged) {
                await reconcileWalletsWithAuthoritativeDrivers({
                    client,
                    verifiedDriverIds: resolvedDriverIds,
                    driverThreshold: savedRow.driver_negative_threshold,
                    passengerThreshold: savedRow.passenger_negative_threshold
                });
            }

            await client.query("COMMIT");
            return savedRow;
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    },

    async reconcileAllWalletThresholds({ verifiedDriverIds }) {
        await ensureFinancialColumns();
        if (!Array.isArray(verifiedDriverIds)) {
            throw createFinancialError(
                "Authoritative verified driver IDs are required to reconcile wallet thresholds",
                503
            );
        }

        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");
            const thresholds = await this.getWalletNegativeThresholds(client, { forShare: true });
            const summary = await reconcileWalletsWithAuthoritativeDrivers({
                client,
                verifiedDriverIds,
                driverThreshold: thresholds.driver_negative_threshold,
                passengerThreshold: thresholds.passenger_negative_threshold
            });
            await client.query("COMMIT");
            return summary;
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    },

    async getProvincialTaxes() {
        const res = await db.query("SELECT * FROM provincial_taxes WHERE is_active = TRUE ORDER BY province_code ASC");
        return res.rows;
    }
};

module.exports = SettingsModel;
