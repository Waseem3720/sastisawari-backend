const CMSModel = require("../models/cms.model");
const { fetchMapConfig } = require("../utils/rideContext");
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
    },

    // GET /api/v1/content/map-config — safe client map provider metadata (never returns googleServerKey)
    async getMapConfig(req, res) {
        try {
            const cfg = (await fetchMapConfig()) || {};
            const enabled = cfg.enabled !== false;
            const mapType = cfg.mapType === "Google Map" ? "Google Map" : "Mapbox";

            return success(res, "Map configuration retrieved", {
                enabled,
                map_type: mapType,
                google_map_key: enabled && mapType === "Google Map" ? (cfg.googleKey || null) : null,
                mapbox_token: enabled && mapType === "Mapbox" ? (cfg.mapboxToken || null) : null,
                default_lat: cfg.defaultLat !== undefined && cfg.defaultLat !== "" ? Number(cfg.defaultLat) : null,
                default_lng: cfg.defaultLng !== undefined && cfg.defaultLng !== "" ? Number(cfg.defaultLng) : null
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    }
};

module.exports = CMSController;
