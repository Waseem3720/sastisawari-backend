const VehicleModel = require("../models/vehicle.model");
const { success, error } = require("../utils/response");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const VehicleController = {
    // GET /api/v1/vehicles/types
    async getTypes(req, res) {
        try {
            const types = await VehicleModel.getVehicleTypes();
            return success(res, "Vehicle types retrieved", types);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/vehicles/brands
    async getBrands(req, res) {
        try {
            const brands = await VehicleModel.getBrands();
            return success(res, "Vehicle brands retrieved", brands);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/vehicles/models?brand_id=...
    async getModels(req, res) {
        try {
            const { brand_id } = req.query;
            if (!brand_id || !UUID_REGEX.test(String(brand_id).trim())) {
                return error(res, "Valid brand_id UUID query parameter is required", 400);
            }

            const models = await VehicleModel.getModelsByBrand(String(brand_id).trim());
            return success(res, "Vehicle models retrieved", models);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = VehicleController;
