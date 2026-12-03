const db = require("../config/db");

let financialColsEnsured = false;
async function ensureFinancialColumns() {
    if (financialColsEnsured) return;
    financialColsEnsured = true;
    try {
        await db.query("ALTER TABLE platform_financial_settings ADD COLUMN IF NOT EXISTS commission_rate_percent NUMERIC(5, 2) DEFAULT 0.00");
    } catch {
        // Ignore if table not initialized yet
    }
}

const SettingsModel = {
    async getFinancialSettings() {
        await ensureFinancialColumns();
        const res = await db.query("SELECT * FROM platform_financial_settings LIMIT 1");
        return res.rows[0] || null;
    },

    async requireFinancialSettings() {
        const settings = await this.getFinancialSettings();
        if (!settings) {
            const err = new Error("Platform financial settings are not configured in Dashboard Settings.");
            err.statusCode = 503;
            throw err;
        }
        return settings;
    },

    async updateFinancialSettings(data = {}) {
        await ensureFinancialColumns();
        const current = await this.getFinancialSettings();
        if (!current) {
            const allowed = [
                "business_model",
                "commission_rate_percent",
                "cancellation_charge_type",
                "cancellation_charge_value",
                "cancellation_charge_status",
                "min_deposit_amount",
                "min_withdrawal_amount",
                "loyalty_points_per_ride",
                "loyalty_conversion_rate",
                "min_redeemable_points"
            ];
            const keys = allowed.filter((key) => data[key] !== undefined && data[key] !== null && data[key] !== "");
            if (!keys.length) {
                const err = new Error("No financial settings fields provided");
                err.statusCode = 400;
                throw err;
            }
            const cols = keys.join(", ");
            const placeholders = keys.map((_, index) => `$${index + 1}`).join(", ");
            const values = keys.map((key) => data[key]);
            const res = await db.query(
                `INSERT INTO platform_financial_settings (${cols}) VALUES (${placeholders}) RETURNING *`,
                values
            );
            return res.rows[0];
        }

        const res = await db.query(
            `UPDATE platform_financial_settings
             SET business_model = COALESCE($2, business_model),
                 commission_rate_percent = COALESCE($3, commission_rate_percent),
                 cancellation_charge_type = COALESCE($4, cancellation_charge_type),
                 cancellation_charge_value = COALESCE($5, cancellation_charge_value),
                 cancellation_charge_status = COALESCE($6, cancellation_charge_status),
                 min_deposit_amount = COALESCE($7, min_deposit_amount),
                 min_withdrawal_amount = COALESCE($8, min_withdrawal_amount),
                 loyalty_points_per_ride = COALESCE($9, loyalty_points_per_ride),
                 loyalty_conversion_rate = COALESCE($10, loyalty_conversion_rate),
                 min_redeemable_points = COALESCE($11, min_redeemable_points),
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING *`,
            [
                current.id,
                data.business_model ?? null,
                data.commission_rate_percent ?? null,
                data.cancellation_charge_type ?? null,
                data.cancellation_charge_value ?? null,
                data.cancellation_charge_status ?? null,
                data.min_deposit_amount ?? null,
                data.min_withdrawal_amount ?? null,
                data.loyalty_points_per_ride ?? null,
                data.loyalty_conversion_rate ?? null,
                data.min_redeemable_points ?? null
            ]
        );
        return res.rows[0];
    },

    async getProvincialTaxes() {
        const res = await db.query("SELECT * FROM provincial_taxes WHERE is_active = TRUE ORDER BY province_code ASC");
        return res.rows;
    }
};

module.exports = SettingsModel;
