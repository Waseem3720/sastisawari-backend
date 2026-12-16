const db = require("../config/db");

const VerticalModel = {
    // 1. City to City (Intercity)
    async saveCityToCityDetails(rideId, {
        ride_type = "personal",
        travel_date,
        departure_time_window,
        vehicle_class = "Economy",
        seats_requested = 1,
        seats_total_available = 4,
        price_per_seat = null,
        luggage_bags_count = 0,
        full_ac_requested = true,
        toll_tax_included = true,
        motorway_only = true,
        notes_for_driver = null,
        origin_city_id = null,
        destination_city_id = null,
        corridor_id = null,
        shared_pool_id = null,
        pricing_source = null,
        estimated_fare_total = null,
        toll_mode = null,
        toll_amount = 0,
        toll_included_in_fare = true,
        fare_breakdown = null,
        seats_reserved = 0,
        seats_remaining = null,
        seat_reservation_status = "none"
    }, client = db) {
        const res = await client.query(
            `INSERT INTO city_to_city_details (
                ride_id, ride_type, travel_date, departure_time_window, vehicle_class,
                seats_requested, seats_total_available, price_per_seat, luggage_bags_count,
                full_ac_requested, toll_tax_included, motorway_only, notes_for_driver,
                origin_city_id, destination_city_id, corridor_id, shared_pool_id,
                pricing_source, estimated_fare_total, toll_mode, toll_amount,
                toll_included_in_fare, fare_breakdown, seats_reserved, seats_remaining,
                seat_reservation_status
            ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
                $14, $15, $16, $17, $18, $19, $20, $21, $22, $23::jsonb, $24, $25, $26
            ) RETURNING *`,
            [
                rideId,
                ride_type,
                travel_date,
                departure_time_window,
                vehicle_class,
                seats_requested,
                seats_total_available,
                price_per_seat,
                luggage_bags_count,
                full_ac_requested,
                toll_tax_included,
                motorway_only,
                notes_for_driver,
                origin_city_id,
                destination_city_id,
                corridor_id,
                shared_pool_id,
                pricing_source,
                estimated_fare_total,
                toll_mode,
                toll_amount,
                toll_included_in_fare,
                fare_breakdown ? JSON.stringify(fare_breakdown) : null,
                seats_reserved,
                seats_remaining,
                seat_reservation_status
            ]
        );
        return res.rows[0];
    },

    async getCityToCityDetails(rideId) {
        const res = await db.query(
            `SELECT c2c.*,
                    oc.name AS origin_city_name,
                    dc.name AS destination_city_name
             FROM city_to_city_details c2c
             LEFT JOIN intercity_cities oc ON oc.id = c2c.origin_city_id
             LEFT JOIN intercity_cities dc ON dc.id = c2c.destination_city_id
             WHERE c2c.ride_id = $1`,
            [rideId]
        );
        return res.rows[0] || null;
    },

    async getCityToCityDetailsByRideIds(rideIds = []) {
        if (!Array.isArray(rideIds) || rideIds.length === 0) return {};
        const res = await db.query(
            `SELECT c2c.*,
                    oc.name AS origin_city_name,
                    dc.name AS destination_city_name
             FROM city_to_city_details c2c
             LEFT JOIN intercity_cities oc ON oc.id = c2c.origin_city_id
             LEFT JOIN intercity_cities dc ON dc.id = c2c.destination_city_id
             WHERE c2c.ride_id = ANY($1::uuid[])`,
            [rideIds]
        );
        const map = {};
        for (const row of res.rows) {
            map[row.ride_id] = row;
        }
        return map;
    },

    // 2. Hourly Rentals
    async getRentalPackages() {
        const res = await db.query("SELECT * FROM rental_packages WHERE is_active = TRUE ORDER BY included_hours ASC");
        return res.rows;
    },

    async saveRentalBookingDetails(rideId, {
        package_id,
        with_driver = true,
        booked_hours
    }, client = db) {
        const res = await client.query(
            `INSERT INTO rental_booking_details (
                ride_id, package_id, with_driver, booked_hours
            ) VALUES ($1, $2, $3, $4)
            RETURNING *`,
            [rideId, package_id, with_driver, booked_hours]
        );
        return res.rows[0];
    },

    async getRentalBookingDetails(rideId) {
        const res = await db.query(
            `SELECT rbd.*, rp.title as package_title, rp.base_fare, rp.included_distance_km, rp.extra_km_fare, rp.extra_hour_fare
             FROM rental_booking_details rbd
             JOIN rental_packages rp ON rbd.package_id = rp.id
             WHERE rbd.ride_id = $1`,
            [rideId]
        );
        return res.rows[0] || null;
    },

    // 3. Courier / Parcel
    async saveParcelDetails(rideId, {
        sender_name,
        sender_phone_masked,
        receiver_name,
        receiver_phone_masked,
        delivery_mode = "to_door",
        weight_tier = "small_5kg",
        item_category,
        confirmation_pin,
        receiver_pays = false
    }, client = db) {
        const res = await client.query(
            `INSERT INTO parcel_booking_details (
                ride_id, sender_name, sender_phone_masked, receiver_name, receiver_phone_masked,
                delivery_mode, weight_tier, item_category, confirmation_pin, receiver_pays
            ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10
            ) RETURNING *`,
            [
                rideId, sender_name, sender_phone_masked, receiver_name, receiver_phone_masked,
                delivery_mode, weight_tier, item_category, confirmation_pin, receiver_pays
            ]
        );
        return res.rows[0];
    },

    async getParcelDetails(rideId) {
        const res = await db.query("SELECT * FROM parcel_booking_details WHERE ride_id = $1", [rideId]);
        return res.rows[0] || null;
    },

    // 4. Freight Logistics
    async saveFreightDetails(rideId, {
        vehicle_category = "small_truck_s",
        vehicle_base_charge = 1500.00,
        loaders_count = 0,
        loaders_charge = 0.00,
        cargo_description,
        cargo_photo_url = null,
        pickup_urgency = "within_20_mins",
        closed_body_required = false,
        passenger_assist_ride = false
    }, client = db) {
        const res = await client.query(
            `INSERT INTO freight_booking_details (
                ride_id, vehicle_category, vehicle_base_charge, loaders_count, loaders_charge,
                cargo_description, cargo_photo_url, pickup_urgency, closed_body_required, passenger_assist_ride
            ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10
            ) RETURNING *`,
            [
                rideId, vehicle_category, vehicle_base_charge, loaders_count, loaders_charge,
                cargo_description, cargo_photo_url, pickup_urgency, closed_body_required, passenger_assist_ride
            ]
        );
        return res.rows[0];
    },

    async getFreightDetails(rideId) {
        const res = await db.query("SELECT * FROM freight_booking_details WHERE ride_id = $1", [rideId]);
        return res.rows[0] || null;
    }
};

module.exports = VerticalModel;
