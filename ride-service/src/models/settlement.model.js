const db = require("../config/db");
const { normalizeUuid } = require("../utils/validation");

const SettlementModel = {
    async ensureTable() {
        await db.query(`CREATE TABLE IF NOT EXISTS ride_settlements (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            ride_id UUID UNIQUE NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
            order_id VARCHAR(20),
            driver_user_id UUID NOT NULL,
            passenger_user_id UUID,
            agreed_fare NUMERIC(10, 2) DEFAULT 0.00,
            status VARCHAR(30) NOT NULL DEFAULT 'pending',
            attempt_count INT NOT NULL DEFAULT 0,
            max_auto_attempts INT NOT NULL DEFAULT 2,
            failure_reason TEXT,
            last_error TEXT,
            subscription_used BOOLEAN NOT NULL DEFAULT FALSE,
            commission_charged NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
            loyalty_awarded BOOLEAN NOT NULL DEFAULT FALSE,
            loyalty_points INT NOT NULL DEFAULT 0,
            next_retry_at TIMESTAMP WITH TIME ZONE,
            last_attempted_at TIMESTAMP WITH TIME ZONE,
            settled_at TIMESTAMP WITH TIME ZONE,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        )`);
        await db.query("CREATE INDEX IF NOT EXISTS idx_ride_settlements_status_retry ON ride_settlements(status, next_retry_at)");
        await db.query("CREATE INDEX IF NOT EXISTS idx_ride_settlements_driver ON ride_settlements(driver_user_id)");
    },

    async acquireRideSettlementLock(rideId, client) {
        const normalizedRideId = normalizeUuid(rideId);
        await client.query(
            "SELECT pg_advisory_xact_lock(hashtext('ride_settlement:' || $1::text))",
            [normalizedRideId]
        );
    },

    async ensureAndLockRecord(ride, client) {
        const normalizedRideId = normalizeUuid(ride.id);
        await client.query(
            `INSERT INTO ride_settlements (
                ride_id, order_id, driver_user_id, passenger_user_id, agreed_fare, status, max_auto_attempts
             ) VALUES ($1, $2, $3, $4, $5, 'pending', 2)
             ON CONFLICT (ride_id) DO NOTHING`,
            [
                normalizedRideId,
                ride.order_id || null,
                normalizeUuid(ride.driver_user_id),
                ride.passenger_user_id ? normalizeUuid(ride.passenger_user_id) : null,
                Number(ride.agreed_fare ?? ride.passenger_proposed_fare ?? 0)
            ]
        );

        const res = await client.query(
            "SELECT * FROM ride_settlements WHERE ride_id = $1 FOR UPDATE",
            [normalizedRideId]
        );
        return res.rows[0] || null;
    },

    async getByRideId(rideId, client = db) {
        const res = await client.query(
            "SELECT * FROM ride_settlements WHERE ride_id = $1 LIMIT 1",
            [normalizeUuid(rideId)]
        );
        return res.rows[0] || null;
    },

    async markSucceeded(rideId, {
        attemptCount,
        subscriptionUsed,
        commissionCharged,
        loyaltyAwarded,
        loyaltyPoints
    }, client) {
        const res = await client.query(
            `UPDATE ride_settlements
             SET status = 'succeeded',
                 attempt_count = $2,
                 subscription_used = $3,
                 commission_charged = $4,
                 loyalty_awarded = $5,
                 loyalty_points = $6,
                 failure_reason = NULL,
                 last_error = NULL,
                 next_retry_at = NULL,
                 last_attempted_at = CURRENT_TIMESTAMP,
                 settled_at = COALESCE(settled_at, CURRENT_TIMESTAMP),
                 updated_at = CURRENT_TIMESTAMP
             WHERE ride_id = $1
             RETURNING *`,
            [
                normalizeUuid(rideId),
                attemptCount,
                Boolean(subscriptionUsed),
                Number(commissionCharged || 0),
                Boolean(loyaltyAwarded),
                Number(loyaltyPoints || 0)
            ]
        );
        return res.rows[0] || null;
    },

    async markFailure(rideId, {
        attemptCount,
        maxAutoAttempts = 2,
        isManualRetry = false,
        errorMessage,
        subscriptionUsed = false,
        commissionCharged = 0,
        loyaltyAwarded = false,
        loyaltyPoints = 0
    }, client) {
        const shouldScheduleAutoRetry = !isManualRetry && attemptCount < maxAutoAttempts;
        const nextStatus = shouldScheduleAutoRetry ? "retry_scheduled" : "failed";
        const reason = String(errorMessage || "Unknown settlement error").slice(0, 1000);

        const res = await client.query(
            `UPDATE ride_settlements
             SET status = $2,
                 attempt_count = $3,
                 failure_reason = $4,
                 last_error = $4,
                 subscription_used = $5,
                 commission_charged = $6,
                 loyalty_awarded = $7,
                 loyalty_points = $8,
                 next_retry_at = CASE WHEN $2 = 'retry_scheduled' THEN CURRENT_TIMESTAMP + INTERVAL '5 seconds' ELSE NULL END,
                 last_attempted_at = CURRENT_TIMESTAMP,
                 updated_at = CURRENT_TIMESTAMP
             WHERE ride_id = $1
             RETURNING *`,
            [
                normalizeUuid(rideId),
                nextStatus,
                attemptCount,
                reason,
                Boolean(subscriptionUsed),
                Number(commissionCharged || 0),
                Boolean(loyaltyAwarded),
                Number(loyaltyPoints || 0)
            ]
        );
        return res.rows[0] || null;
    },

    async findDueRetryRideIds(limit = 10) {
        const res = await db.query(
            `SELECT ride_id
             FROM ride_settlements
             WHERE status = 'retry_scheduled'
               AND attempt_count < max_auto_attempts
               AND next_retry_at <= CURRENT_TIMESTAMP
             ORDER BY next_retry_at ASC
             LIMIT $1`,
            [limit]
        );
        return res.rows.map((r) => r.ride_id);
    },

    async listAdmin({ status = null, limit = 100, offset = 0 } = {}) {
        const params = [];
        let whereClause = "";
        const normalizedStatus = status && String(status).trim().toLowerCase();
        if (normalizedStatus && normalizedStatus !== "all") {
            params.push(normalizedStatus);
            whereClause = `WHERE rs.status = $${params.length}`;
        }

        params.push(limit, offset);
        const rowsRes = await db.query(
            `SELECT rs.*, r.service_type, r.status AS ride_status, r.completed_at AS ride_completed_at
             FROM ride_settlements rs
             JOIN rides r ON rs.ride_id = r.id
             ${whereClause}
             ORDER BY
                CASE rs.status
                    WHEN 'failed' THEN 0
                    WHEN 'retry_scheduled' THEN 1
                    WHEN 'pending' THEN 2
                    ELSE 3
                END,
                rs.updated_at DESC
             LIMIT $${params.length - 1} OFFSET $${params.length}`,
            params
        );

        const summaryRes = await db.query(
            `SELECT
                COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
                COUNT(*) FILTER (WHERE status = 'retry_scheduled')::int AS retry_scheduled,
                COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
                COUNT(*) FILTER (WHERE status = 'succeeded')::int AS succeeded
             FROM ride_settlements`
        );

        return {
            rows: rowsRes.rows,
            summary: summaryRes.rows[0] || {
                total: 0,
                failed: 0,
                retry_scheduled: 0,
                pending: 0,
                succeeded: 0
            }
        };
    }
};

module.exports = SettlementModel;
