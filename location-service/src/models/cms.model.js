const db = require("../config/db");

const CMSModel = {
    async getOnboardingScreens(targetAudience = "customer") {
        const res = await db.query(
            `SELECT * FROM onboarding_screens
             WHERE is_active = TRUE AND (target_audience = $1 OR target_audience = 'all')
             ORDER BY display_order ASC`,
            [targetAudience]
        );
        return res.rows;
    },

    async getPromotionalBanners(targetAudience = "all") {
        const res = await db.query(
            `SELECT * FROM promotional_banners
             WHERE is_active = TRUE AND (target_audience = $1 OR target_audience = 'all')
             ORDER BY created_at DESC`,
            [targetAudience]
        );
        return res.rows;
    }
};

module.exports = CMSModel;
