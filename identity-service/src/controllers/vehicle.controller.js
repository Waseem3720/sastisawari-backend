const VehicleModel = require("../models/vehicle.model");
const { success, error } = require("../utils/response");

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
            if (!brand_id) {
                return error(res, "brand_id query parameter is required", 400);
            }

            const models = await VehicleModel.getModelsByBrand(brand_id);
            return success(res, "Vehicle models retrieved", models);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = VehicleController;
