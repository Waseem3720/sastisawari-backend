const CMSModel = require("../models/cms.model");
const { success, error } = require("../utils/response");

const CMSController = {
    // GET /api/v1/content/onboarding?audience={customer|driver}
    async getOnboarding(req, res) {
        try {
            const audience = req.query.audience || "customer";
            const screens = await CMSModel.getOnboardingScreens(audience);
            return success(res, "Onboarding screens retrieved", screens);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/content/banners?audience={all|customer|driver}
    async getBanners(req, res) {
        try {
            const audience = req.query.audience || "all";
            const banners = await CMSModel.getPromotionalBanners(audience);
            return success(res, "Promotional banners retrieved", banners);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = CMSController;
