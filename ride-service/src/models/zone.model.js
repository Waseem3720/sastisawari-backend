const db = require("../config/db");

const ZoneModel = {
    async getZones() {
        const res = await db.query("SELECT * FROM operational_zones WHERE is_active = TRUE ORDER BY city, name");
        return res.rows;
    },

    async getZoneFare(zoneId, vehicleTypeCode) {
        const res = await db.query(
            "SELECT * FROM zone_fare_configs WHERE zone_id = $1 AND vehicle_type_code = $2",
            [zoneId, vehicleTypeCode]
        );
        return res.rows[0] || null;
    },

    async getSurgeRule() {
        const res = await db.query("SELECT * FROM surge_pricing_rules WHERE is_enabled = TRUE LIMIT 1");
        return res.rows[0] || null;
    }
};

module.exports = ZoneModel;
