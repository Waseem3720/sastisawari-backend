const db = require("../config/db");

const VehicleModel = {
    async getVehicleTypes() {
        const res = await db.query(
            "SELECT * FROM vehicle_types WHERE is_active = TRUE ORDER BY seating_capacity ASC"
        );
        return res.rows;
    },

    async getBrands() {
        const res = await db.query(
            "SELECT * FROM vehicle_brands WHERE is_active = TRUE ORDER BY name ASC"
        );
        return res.rows;
    },

    async getModelsByBrand(brandId) {
        const res = await db.query(
            "SELECT * FROM vehicle_models WHERE brand_id = $1 AND is_active = TRUE ORDER BY name ASC",
            [brandId]
        );
        return res.rows;
    }
};

module.exports = VehicleModel;
