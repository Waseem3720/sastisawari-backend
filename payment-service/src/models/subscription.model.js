const db = require("../config/db");

const SubscriptionModel = {
    async getActivePlans() {
        const res = await db.query("SELECT * FROM subscription_plans WHERE is_active = TRUE ORDER BY price_pkr ASC");
        return res.rows;
    },

    async getPlanById(id) {
        const res = await db.query("SELECT * FROM subscription_plans WHERE id = $1", [id]);
        return res.rows[0] || null;
    },

    async createSubscription({ driver_user_id, plan_id, payment_method, price_paid, duration_days, duration_hours = null }, client = db) {
        // Calculate expiry timestamp
        let intervalString = `${duration_days} days`;
        if (duration_hours && duration_hours > 0) {
            intervalString = `${duration_hours} hours`;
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
        const res = await db.query(
            `SELECT ds.*, sp.name as plan_name, sp.max_bookings
             FROM driver_subscriptions ds
             JOIN subscription_plans sp ON ds.plan_id = sp.id
             WHERE ds.driver_user_id = $1
               AND ds.status = 'active'
               AND ds.expires_at > CURRENT_TIMESTAMP
             ORDER BY ds.expires_at DESC
             LIMIT 1`,
            [driverUserId]
        );
        return res.rows[0] || null;
    },

    async getDriverHistory(driverUserId) {
        const res = await db.query(
            `SELECT ds.*, sp.name as plan_name
             FROM driver_subscriptions ds
             JOIN subscription_plans sp ON ds.plan_id = sp.id
             WHERE ds.driver_user_id = $1
             ORDER BY ds.created_at DESC`,
            [driverUserId]
        );
        return res.rows;
    },

    async getAllHistoryAdmin({ limit = 20, offset = 0 }) {
        const res = await db.query(
            `SELECT ds.*, sp.name as plan_name
             FROM driver_subscriptions ds
             JOIN subscription_plans sp ON ds.plan_id = sp.id
             ORDER BY ds.created_at DESC
             LIMIT $1 OFFSET $2`,
            [limit, offset]
        );
        return res.rows;
    },

    async createPlan({ name, description, price_pkr, duration_days, duration_hours = null, max_bookings = -1, plan_type = "paid" }) {
        const res = await db.query(
            `INSERT INTO subscription_plans (
                name, description, price_pkr, duration_days, duration_hours, max_bookings, plan_type
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING *`,
            [name, description, price_pkr, duration_days, duration_hours, max_bookings, plan_type]
        );
        return res.rows[0];
    }
};

module.exports = SubscriptionModel;
