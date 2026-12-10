const db = require("../config/db");

function createHttpError(message, statusCode = 400) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

function formatSubscriptionRecord(row) {
    if (!row) return null;
    const rawStatus = String(row.status || "active").toLowerCase();
    const expiresMs = row.expires_at ? new Date(row.expires_at).getTime() : NaN;
    const isExpired = rawStatus === "expired"
        || (rawStatus === "active" && Number.isFinite(expiresMs) && expiresMs <= Date.now());
    const effectiveStatus = rawStatus === "cancelled"
        ? "cancelled"
        : (isExpired ? "expired" : rawStatus);

    const hasMaxBookings = row.max_bookings !== undefined && row.max_bookings !== null;
    const maxBookings = hasMaxBookings ? Number(row.max_bookings) : null;
    const bookingsUsed = Number(row.bookings_used || 0);
    const isUnlimited = maxBookings === -1;
    const bookingsRemaining = maxBookings === null
        ? null
        : (isUnlimited ? null : Math.max(0, maxBookings - bookingsUsed));
    const hasRemainingBookings = maxBookings === null
        ? true
        : (isUnlimited || bookingsUsed < maxBookings);

    return {
        ...row,
        bookings_used: bookingsUsed,
        status: effectiveStatus,
        ...(maxBookings !== null
            ? {
                max_bookings: maxBookings,
                bookings_remaining: bookingsRemaining,
                is_unlimited: isUnlimited,
                has_remaining_bookings: hasRemainingBookings
            }
            : {})
    };
}

const SubscriptionModel = {
    formatSubscriptionRecord,

    async getActivePlans() {
        const res = await db.query("SELECT * FROM subscription_plans WHERE is_active = TRUE ORDER BY price_pkr ASC");
        return res.rows;
    },

    async getPlanById(id, client = db) {
        const res = await client.query("SELECT * FROM subscription_plans WHERE id = $1", [id]);
        return res.rows[0] || null;
    },

    async acquireDriverPurchaseLock(driverUserId, client) {
        const normalizedDriverId = String(driverUserId ?? "").trim().toLowerCase();
        await client.query(
            "SELECT pg_advisory_xact_lock(hashtext('sub_purchase:' || $1::text))",
            [normalizedDriverId]
        );
    },

    async expireStaleSubscriptionsForDriver(driverUserId, client = db) {
        const res = await client.query(
            `UPDATE driver_subscriptions
             SET status = 'expired'
             WHERE driver_user_id = $1
               AND status = 'active'
               AND expires_at <= CURRENT_TIMESTAMP
             RETURNING id`,
            [driverUserId]
        );
        return res.rows;
    },

    async getUsableActiveSubscription(driverUserId, client = db, { forUpdate = false } = {}) {
        const lockClause = forUpdate ? "FOR UPDATE OF ds" : "";
        const res = await client.query(
            `SELECT ds.*, sp.name as plan_name, sp.max_bookings, sp.plan_type, sp.duration_days, sp.duration_hours
             FROM driver_subscriptions ds
             JOIN subscription_plans sp ON ds.plan_id = sp.id
             WHERE ds.driver_user_id = $1
               AND ds.status = 'active'
               AND ds.expires_at > CURRENT_TIMESTAMP
               AND (sp.max_bookings = -1 OR ds.bookings_used < sp.max_bookings)
             ORDER BY ds.created_at DESC, ds.expires_at DESC
             LIMIT 1
             ${lockClause}`,
            [driverUserId]
        );
        return formatSubscriptionRecord(res.rows[0] || null);
    },

    async createSubscription({ driver_user_id, plan_id, payment_method, price_paid, duration_days, duration_hours = null }, client = db) {
        const hours = duration_hours != null ? Number(duration_hours) : 0;
        const days = duration_days != null ? Number(duration_days) : 0;

        let intervalString = null;
        if (Number.isInteger(hours) && hours > 0) {
            intervalString = `${hours} hours`;
        } else if (Number.isInteger(days) && days > 0) {
            intervalString = `${days} days`;
        } else {
            throw createHttpError("Subscription plan must have a positive duration in days or hours", 400);
        }

        const res = await client.query(
            `INSERT INTO driver_subscriptions (
                driver_user_id, plan_id, payment_method, price_paid,
                starts_at, expires_at, status
            ) VALUES (
                $1, $2, $3, $4,
                CURRENT_TIMESTAMP, CURRENT_TIMESTAMP + $5::INTERVAL, 'active'
            ) RETURNING *`,
            [driver_user_id, plan_id, payment_method, price_paid, intervalString]
        );
        return res.rows[0];
    },

    async getActiveSubscription(driverUserId) {
        return this.getUsableActiveSubscription(driverUserId, db);
    },

    async getDriverHistory(driverUserId) {
        const res = await db.query(
            `SELECT ds.*,
                    CASE
                        WHEN ds.status = 'active' AND ds.expires_at <= CURRENT_TIMESTAMP
                            THEN 'expired'::subscription_status_enum
                        ELSE ds.status
                    END AS status,
                    sp.name as plan_name,
                    sp.max_bookings,
                    sp.plan_type,
                    sp.duration_days,
                    sp.duration_hours
             FROM driver_subscriptions ds
             JOIN subscription_plans sp ON ds.plan_id = sp.id
             WHERE ds.driver_user_id = $1
             ORDER BY ds.created_at DESC`,
            [driverUserId]
        );
        return res.rows.map(formatSubscriptionRecord);
    },

    async getAllHistoryAdmin({ limit = 20, offset = 0 }) {
        const res = await db.query(
            `SELECT ds.*,
                    CASE
                        WHEN ds.status = 'active' AND ds.expires_at <= CURRENT_TIMESTAMP
                            THEN 'expired'::subscription_status_enum
                        ELSE ds.status
                    END AS status,
                    sp.name as plan_name,
                    sp.max_bookings,
                    sp.plan_type,
                    sp.duration_days,
                    sp.duration_hours
             FROM driver_subscriptions ds
             JOIN subscription_plans sp ON ds.plan_id = sp.id
             ORDER BY ds.created_at DESC
             LIMIT $1 OFFSET $2`,
            [limit, offset]
        );
        return res.rows.map(formatSubscriptionRecord);
    },

    async createPlan({
        name,
        description = null,
        price_pkr,
        duration_days,
        duration_hours = null,
        max_bookings = -1,
        plan_type = "paid",
        is_active = true
    }) {
        const res = await db.query(
            `INSERT INTO subscription_plans (
                name, description, price_pkr, duration_days, duration_hours, max_bookings, plan_type, is_active
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            RETURNING *`,
            [name, description, price_pkr, duration_days, duration_hours, max_bookings, plan_type, Boolean(is_active)]
        );
        return res.rows[0];
    },

    async updatePlan(id, fields) {
        const allowed = [
            "name",
            "description",
            "price_pkr",
            "duration_days",
            "duration_hours",
            "max_bookings",
            "plan_type",
            "is_active"
        ];
        const keys = Object.keys(fields || {}).filter((key) => allowed.includes(key));
        if (!keys.length) return null;

        const sets = keys.map((key, index) => `${key} = $${index + 1}`).join(", ");
        const values = keys.map((key) => fields[key]);
        values.push(id);
        const res = await db.query(
            `UPDATE subscription_plans SET ${sets} WHERE id = $${values.length} RETURNING *`,
            values
        );
        return res.rows[0] || null;
    }
};

module.exports = SubscriptionModel;
