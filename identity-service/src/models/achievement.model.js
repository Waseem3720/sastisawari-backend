const { randomUUID } = require("crypto");
const db = require("../config/db");

const SYSTEM_SETTINGS_KEY = "sasti-sawari-achievement-system";
const ALLOWED_CATEGORIES = ["rides", "rating", "earnings", "cancellation"];

const DEFAULT_REWARD_CATEGORIES = [
    {
        id: "rides",
        label: "Completed Rides",
        subtitle: "Milestone rides completed",
        conditionLabel: "Completed Rides",
        operator: "≥",
        unit: "rides",
        tone: {
            head: "bg-blue-bg/40",
            icon: "bg-blue-bg text-blue-text",
            chip: "bg-blue-bg text-blue-text",
            pill: "bg-blue-bg text-blue-text"
        }
    },
    {
        id: "rating",
        label: "Average Rating",
        subtitle: "High passenger satisfaction",
        conditionLabel: "Average Rating",
        operator: "≥",
        unit: "star",
        tone: {
            head: "bg-amber-bg/40",
            icon: "bg-amber-bg text-amber-text",
            chip: "bg-amber-bg text-amber-text",
            pill: "bg-amber-bg text-amber-text"
        }
    },
    {
        id: "earnings",
        label: "Total Earnings",
        subtitle: "Lifetime net fare milestones",
        conditionLabel: "Total Earnings (PKR)",
        operator: "≥",
        unit: "pkr",
        tone: {
            head: "bg-green-bg/40",
            icon: "bg-green-bg text-green-text",
            chip: "bg-green-bg text-green-text",
            pill: "bg-green-bg text-green-text"
        }
    },
    {
        id: "cancellation",
        label: "Low Cancellation",
        subtitle: "Reliable trip completion",
        conditionLabel: "Cancellation Rate",
        operator: "≤",
        unit: "percent",
        tone: {
            head: "bg-red-bg/40",
            icon: "bg-red-bg text-red-text",
            chip: "bg-red-bg text-red-text",
            pill: "bg-red-bg text-red-text"
        }
    }
];

let initPromise = null;
async function ensureTablesAndDefaults() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
        try {
            await db.query(`CREATE TABLE IF NOT EXISTS achievement_badges (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                badge_type VARCHAR(20) NOT NULL CHECK (badge_type IN ('performance', 'achievement')),
                name VARCHAR(120) NOT NULL,
                icon VARCHAR(20) DEFAULT '🏆',
                image_url TEXT,
                perks TEXT NOT NULL,
                rides_target INT DEFAULT 0,
                rating_target NUMERIC(3, 2) DEFAULT 0.00,
                earnings_target NUMERIC(12, 2) DEFAULT 0.00,
                cancel_rate_max NUMERIC(5, 2) DEFAULT 0.00,
                category VARCHAR(30),
                threshold_value NUMERIC(12, 2) DEFAULT 0.00,
                is_active BOOLEAN DEFAULT TRUE,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            )`);
            await db.query(`CREATE TABLE IF NOT EXISTS driver_achievements (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                driver_profile_id UUID NOT NULL REFERENCES driver_profiles(id) ON DELETE CASCADE,
                badge_id UUID NOT NULL REFERENCES achievement_badges(id) ON DELETE CASCADE,
                earned_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT uq_driver_badge UNIQUE (driver_profile_id, badge_id)
            )`);

            const catCount = await db.query(
                "SELECT COUNT(*)::int AS cnt FROM dashboard_resources WHERE resource_type = 'rewards/categories'"
            );
            if ((catCount.rows[0]?.cnt || 0) === 0) {
                for (const cat of DEFAULT_REWARD_CATEGORIES) {
                    await db.query(
                        "INSERT INTO dashboard_resources (id, resource_type, data) VALUES ($1, 'rewards/categories', $2)",
                        [randomUUID(), cat]
                    );
                }
            }

            await db.query(
                `INSERT INTO dashboard_settings (key, value)
                 VALUES ($1, $2::jsonb)
                 ON CONFLICT (key) DO NOTHING`,
                [SYSTEM_SETTINGS_KEY, JSON.stringify({ enabled: true })]
            );
        } catch (err) {
            console.error("Achievement tables init warning:", err.message);
        }
    })();
    return initPromise;
}

function mapBadgeRow(row) {
    if (!row) return null;
    return {
        id: row.id,
        badgeType: row.badge_type,
        type: row.badge_type,
        name: row.name,
        icon: row.icon || "🏆",
        image: row.image_url || null,
        perks: row.perks,
        rides: Number(row.rides_target || 0),
        rating: Number(row.rating_target || 0),
        earnings: Number(row.earnings_target || 0),
        cancelRate: Number(row.cancel_rate_max || 0),
        category: row.category || null,
        value: Number(row.threshold_value || 0),
        isActive: Boolean(row.is_active),
        createdAt: row.created_at,
        updatedAt: row.updated_at
    };
}

function doesDriverQualify(badge, { ridesCount = 0, ratingAvg = 0, totalEarnings = 0, cancelRatePercent = 0 }) {
    if (!badge || !badge.is_active) return false;

    if (badge.badge_type === "performance") {
        const ridesTarget = Number(badge.rides_target || 0);
        const ratingTarget = Number(badge.rating_target || 0);
        const earningsTarget = Number(badge.earnings_target || 0);
        const cancelMax = Number(badge.cancel_rate_max || 0);

        const hasAnyCriteria = ridesTarget > 0 || ratingTarget > 0 || earningsTarget > 0 || cancelMax > 0;
        if (!hasAnyCriteria) return false;

        if (ridesTarget > 0 && ridesCount < ridesTarget) return false;
        if (ratingTarget > 0 && ratingAvg < ratingTarget) return false;
        if (earningsTarget > 0 && totalEarnings < earningsTarget) return false;
        if (cancelMax > 0 && (ridesCount <= 0 || cancelRatePercent > cancelMax)) return false;
        return true;
    }

    if (badge.badge_type === "achievement") {
        const target = Number(badge.threshold_value || 0);
        if (target <= 0) return false;

        switch (badge.category) {
            case "rides":
                return ridesCount >= target;
            case "rating":
                return ridesCount > 0 && ratingAvg >= target;
            case "earnings":
                return totalEarnings >= target;
            case "cancellation":
                return ridesCount > 0 && cancelRatePercent <= target;
            default:
                return false;
        }
    }

    return false;
}

const AchievementModel = {
    ALLOWED_CATEGORIES,
    ensureTablesAndDefaults,
    doesDriverQualify,

    async getSystemSettings() {
        await ensureTablesAndDefaults();
        const res = await db.query(
            "SELECT value FROM dashboard_settings WHERE key = $1 LIMIT 1",
            [SYSTEM_SETTINGS_KEY]
        );
        const val = res.rows[0]?.value;
        return { enabled: val?.enabled !== false };
    },

    async setSystemEnabled(enabled) {
        await ensureTablesAndDefaults();
        const nextVal = { enabled: Boolean(enabled) };
        await db.query(
            `INSERT INTO dashboard_settings (key, value, updated_at)
             VALUES ($1, $2::jsonb, CURRENT_TIMESTAMP)
             ON CONFLICT (key) DO UPDATE SET
                value = EXCLUDED.value,
                updated_at = CURRENT_TIMESTAMP`,
            [SYSTEM_SETTINGS_KEY, JSON.stringify(nextVal)]
        );
        return nextVal;
    },

    async listBadges() {
        await ensureTablesAndDefaults();
        const res = await db.query(
            "SELECT * FROM achievement_badges ORDER BY created_at ASC"
        );
        const mapped = res.rows.map(mapBadgeRow);
        return {
            performance: mapped.filter((b) => b.badgeType === "performance"),
            achievement: mapped.filter((b) => b.badgeType === "achievement")
        };
    },

    async createBadge(payload) {
        await ensureTablesAndDefaults();
        const res = await db.query(
            `INSERT INTO achievement_badges (
                badge_type, name, icon, image_url, perks,
                rides_target, rating_target, earnings_target, cancel_rate_max,
                category, threshold_value, is_active
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
             RETURNING *`,
            [
                payload.badge_type,
                payload.name,
                payload.icon || "🏆",
                payload.image_url || null,
                payload.perks,
                payload.rides_target ?? 0,
                payload.rating_target ?? 0,
                payload.earnings_target ?? 0,
                payload.cancel_rate_max ?? 0,
                payload.category || null,
                payload.threshold_value ?? 0,
                payload.is_active !== false
            ]
        );
        return mapBadgeRow(res.rows[0]);
    },

    async updateBadge(id, payload) {
        await ensureTablesAndDefaults();
        const res = await db.query(
            `UPDATE achievement_badges
             SET name = COALESCE($2, name),
                 icon = COALESCE($3, icon),
                 image_url = $4,
                 perks = COALESCE($5, perks),
                 rides_target = COALESCE($6, rides_target),
                 rating_target = COALESCE($7, rating_target),
                 earnings_target = COALESCE($8, earnings_target),
                 cancel_rate_max = COALESCE($9, cancel_rate_max),
                 category = COALESCE($10, category),
                 threshold_value = COALESCE($11, threshold_value),
                 is_active = COALESCE($12, is_active),
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING *`,
            [
                id,
                payload.name ?? null,
                payload.icon ?? null,
                payload.image_url !== undefined ? payload.image_url : null,
                payload.perks ?? null,
                payload.rides_target ?? null,
                payload.rating_target ?? null,
                payload.earnings_target ?? null,
                payload.cancel_rate_max ?? null,
                payload.category ?? null,
                payload.threshold_value ?? null,
                payload.is_active ?? null
            ]
        );
        return mapBadgeRow(res.rows[0]);
    },

    async deleteBadge(id) {
        await ensureTablesAndDefaults();
        const res = await db.query(
            "DELETE FROM achievement_badges WHERE id = $1 RETURNING id",
            [id]
        );
        return Boolean(res.rows[0]);
    },

    async evaluateAndGetDriverAchievements({
        driverProfileId,
        ridesCount = 0,
        ratingAvg = 0,
        totalEarnings = 0,
        cancelRatePercent = 0
    }) {
        await ensureTablesAndDefaults();
        const [sys, badgesRes] = await Promise.all([
            this.getSystemSettings(),
            db.query("SELECT * FROM achievement_badges WHERE is_active = TRUE ORDER BY created_at ASC")
        ]);

        const activeBadges = badgesRes.rows;
        if (sys.enabled && activeBadges.length > 0) {
            for (const badge of activeBadges) {
                if (doesDriverQualify(badge, { ridesCount, ratingAvg, totalEarnings, cancelRatePercent })) {
                    await db.query(
                        `INSERT INTO driver_achievements (driver_profile_id, badge_id)
                         VALUES ($1, $2)
                         ON CONFLICT (driver_profile_id, badge_id) DO NOTHING`,
                        [driverProfileId, badge.id]
                    );
                }
            }
        }

        const earnedRes = await db.query(
            `SELECT da.earned_at, ab.*
             FROM driver_achievements da
             JOIN achievement_badges ab ON da.badge_id = ab.id
             WHERE da.driver_profile_id = $1
             ORDER BY da.earned_at ASC`,
            [driverProfileId]
        );

        const earnedBadges = earnedRes.rows.map((row) => ({
            ...mapBadgeRow(row),
            earnedAt: row.earned_at
        }));

        return {
            systemEnabled: sys.enabled,
            badgesEarned: earnedBadges.length,
            badgesTotal: activeBadges.length,
            earnedBadges
        };
    }
};

ensureTablesAndDefaults().catch(() => {});

module.exports = AchievementModel;
