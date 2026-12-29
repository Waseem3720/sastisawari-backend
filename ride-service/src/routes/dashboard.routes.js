const express = require("express");
const router = express.Router();
const { Pool } = require("pg");
const db = require("../config/db");
const { adminAuthMiddleware } = require("../middleware/auth.middleware");
const { success, error } = require("../utils/response");
const ServiceModel = require("../models/service.model");
const { randomUUID } = require("crypto");
const { attachDriverSummaries, findUsersContactsByIds } = require("../config/identityDb");
const { fetchDriverLocation } = require("../utils/notificationBridge");
const { normalizeUuid } = require("../utils/validation");

// Cross-service read-only pools (dashboard aggregation ke liye).
if (!process.env.IDENTITY_DATABASE_URL || !process.env.PAYMENT_DATABASE_URL) {
    throw new Error("IDENTITY_DATABASE_URL and PAYMENT_DATABASE_URL must be configured in environment variables");
}

function auxPool(connectionString, label) {
    const aux = new Pool({
        connectionString,
        ...(connectionString.includes("sslmode=require") && { ssl: { rejectUnauthorized: false } }),
        max: 5,
        connectionTimeoutMillis: 2000
    });
    aux.on("error", (err) => {
        console.error(`Unexpected error on idle ${label} client`, err);
    });
    return aux;
}
const identityDb = auxPool(process.env.IDENTITY_DATABASE_URL, "identityDb");
const paymentDb = auxPool(process.env.PAYMENT_DATABASE_URL, "paymentDb");

// Dashboard resources jo ride-service ke paas hain ('services' explicit key-aware CRUD use karta hai).
const GENERIC = ["offers", "dispatch/users", "zones/zone", "zones/surge"];

(async () => {
    try {
        await db.query(`CREATE TABLE IF NOT EXISTS dashboard_resources (
            id UUID PRIMARY KEY,
            resource_type VARCHAR(80) NOT NULL,
            data JSONB NOT NULL,
            created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        )`);
        await db.query("CREATE INDEX IF NOT EXISTS idx_dashboard_resources_type ON dashboard_resources(resource_type)");
        await db.query(`CREATE TABLE IF NOT EXISTS ride_settings (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            offer_timeout_seconds INT NOT NULL,
            search_timer_seconds INT NOT NULL,
            updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        )`);
    } catch (err) {
        console.error("Dashboard tables init failed:", err.message);
    }
})();

async function listResource(type) {
    const res = await db.query(
        "SELECT data FROM dashboard_resources WHERE resource_type = $1 ORDER BY created_at ASC",
        [type]
    );
    return res.rows.map((row) => row.data);
}

async function createResource(type, data) {
    const item = { ...data, id: data.id || randomUUID() };
    await db.query(
        "INSERT INTO dashboard_resources (id, resource_type, data) VALUES ($1, $2, $3)",
        [item.id, type, item]
    );
    return item;
}

async function updateResource(type, id, data) {
    const res = await db.query(
        `UPDATE dashboard_resources SET data = data || $3::jsonb
         WHERE resource_type = $1 AND id = $2 RETURNING data`,
        [type, id, data]
    );
    return res.rows[0] ? res.rows[0].data : null;
}

async function deleteResource(type, id) {
    const res = await db.query(
        "DELETE FROM dashboard_resources WHERE resource_type = $1 AND id = $2 RETURNING id",
        [type, id]
    );
    return Boolean(res.rows[0]);
}

router.get("/admin/services", adminAuthMiddleware, async (req, res) => {
    try {
        return success(res, "Records retrieved", await ServiceModel.listServices());
    } catch (err) {
        return error(res, err.message, err.statusCode || 500);
    }
});

router.get("/admin/services/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const service = await ServiceModel.getService(req.params.id);
        if (!service) return error(res, "Service not found", 404);
        return success(res, "Record retrieved", service);
    } catch (err) {
        return error(res, err.message, err.statusCode || 500);
    }
});

router.post("/admin/services", adminAuthMiddleware, async (req, res) => {
    try {
        const created = await ServiceModel.createService(req.body || {});
        return success(res, "Record created", created, 201);
    } catch (err) {
        return error(res, err.message, err.statusCode || 500);
    }
});

router.put("/admin/services/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const updated = await ServiceModel.updateService(req.params.id, req.body || {});
        if (!updated) return error(res, "Record not found", 404);
        return success(res, "Record updated", updated);
    } catch (err) {
        return error(res, err.message, err.statusCode || 500);
    }
});

router.delete("/admin/services/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const deleted = await ServiceModel.deleteService(req.params.id);
        if (!deleted) return error(res, "Record not found", 404);
        return success(res, "Record deleted");
    } catch (err) {
        return error(res, err.message, err.statusCode || 500);
    }
});

GENERIC.forEach((type) => {
    router.get(`/admin/${type}`, adminAuthMiddleware, async (req, res) => {
        try {
            return success(res, "Records retrieved", await listResource(type));
        } catch (err) {
            return error(res, err.message, 500);
        }
    });
    router.post(`/admin/${type}`, adminAuthMiddleware, async (req, res) => {
        try {
            return success(res, "Record created", await createResource(type, req.body || {}), 201);
        } catch (err) {
            return error(res, err.message, 500);
        }
    });
    router.put(`/admin/${type}/:id`, adminAuthMiddleware, async (req, res) => {
        try {
            const updated = await updateResource(type, req.params.id, req.body || {});
            if (!updated) return error(res, "Record not found", 404);
            return success(res, "Record updated", updated);
        } catch (err) {
            return error(res, err.message, 500);
        }
    });
    router.delete(`/admin/${type}/:id`, adminAuthMiddleware, async (req, res) => {
        try {
            if (!(await deleteResource(type, req.params.id))) return error(res, "Record not found", 404);
            return success(res, "Record deleted");
        } catch (err) {
            return error(res, err.message, 500);
        }
    });
});

function computeWeeklyDelta(currentValue, previousValue) {
    const curr = Number(currentValue || 0);
    const prev = Number(previousValue || 0);

    if (curr === 0 && prev === 0) {
        return { delta: "0%", deltaLabel: "vs last week", trend: "flat" };
    }
    if (prev <= 0 && curr > 0) {
        return { delta: "Up from 0", deltaLabel: "vs last week", trend: "up" };
    }
    const pct = Math.round(((curr - prev) / prev) * 100);
    if (pct > 0) {
        return { delta: `+${pct}%`, deltaLabel: "vs last week", trend: "up" };
    }
    if (pct < 0) {
        return { delta: `-${Math.abs(pct)}%`, deltaLabel: "vs last week", trend: "down" };
    }
    return { delta: "0%", deltaLabel: "vs last week", trend: "flat" };
}

// GET /api/v1/admin/dashboard/stats
router.get("/admin/dashboard/stats", adminAuthMiddleware, async (req, res) => {
    try {
        const rides = (await db.query(
            `SELECT count(*)::int AS total,
                    count(*) FILTER (WHERE created_at >= NOW() - interval '7 days')::int AS bookings_curr_7d,
                    count(*) FILTER (WHERE created_at >= NOW() - interval '14 days' AND created_at < NOW() - interval '7 days')::int AS bookings_prev_7d,
                    count(*) FILTER (WHERE status = 'completed')::int AS completed,
                    count(*) FILTER (WHERE status = 'ongoing')::int AS ongoing,
                    coalesce(sum(agreed_fare) FILTER (WHERE status = 'completed'), 0) AS earnings,
                    coalesce(sum(agreed_fare) FILTER (WHERE status = 'completed' AND COALESCE(completed_at, created_at) >= NOW() - interval '7 days'), 0) AS earnings_curr_7d,
                    coalesce(sum(agreed_fare) FILTER (WHERE status = 'completed' AND COALESCE(completed_at, created_at) >= NOW() - interval '14 days' AND COALESCE(completed_at, created_at) < NOW() - interval '7 days'), 0) AS earnings_prev_7d
             FROM rides`
        )).rows[0];

        let drivers = 0;
        let driversCurr7d = 0;
        let driversPrev7d = 0;
        let customers = 0;
        let customersCurr7d = 0;
        let customersPrev7d = 0;
        try {
            const driverRow = (await identityDb.query(
                `SELECT count(*)::int AS c,
                        count(*) FILTER (WHERE created_at >= NOW() - interval '7 days')::int AS curr_7d,
                        count(*) FILTER (WHERE created_at >= NOW() - interval '14 days' AND created_at < NOW() - interval '7 days')::int AS prev_7d
                 FROM driver_profiles`
            )).rows[0];
            drivers = driverRow.c;
            driversCurr7d = driverRow.curr_7d;
            driversPrev7d = driverRow.prev_7d;

            const customerRow = (await identityDb.query(
                `SELECT count(*)::int AS c,
                        count(*) FILTER (WHERE created_at >= NOW() - interval '7 days')::int AS curr_7d,
                        count(*) FILTER (WHERE created_at >= NOW() - interval '14 days' AND created_at < NOW() - interval '7 days')::int AS prev_7d
                 FROM users WHERE primary_role = 'passenger'`
            )).rows[0];
            customers = customerRow.c;
            customersCurr7d = customerRow.curr_7d;
            customersPrev7d = customerRow.prev_7d;
        } catch { /* identity DB reachable na ho to 0 */ }

        let reserves = 0;
        let reservesNet7d = 0;
        try {
            reserves = Number((await paymentDb.query("SELECT coalesce(sum(current_balance), 0) AS s FROM wallets")).rows[0].s || 0);
            reservesNet7d = Number((await paymentDb.query(
                `SELECT coalesce(sum(CASE WHEN txn_type = 'credit' THEN amount ELSE -amount END), 0) AS net_7d
                 FROM wallet_transactions
                 WHERE created_at >= NOW() - interval '7 days'`
            )).rows[0].net_7d || 0);
        } catch { /* payment DB reachable na ho to 0 */ }

        const money = (n) => `Rs ${Number(n || 0).toLocaleString()}`;
        const bookingsDelta = computeWeeklyDelta(rides.bookings_curr_7d, rides.bookings_prev_7d);
        const driversDelta = computeWeeklyDelta(driversCurr7d, driversPrev7d);
        const customersDelta = computeWeeklyDelta(customersCurr7d, customersPrev7d);
        const earningsDelta = computeWeeklyDelta(rides.earnings_curr_7d, rides.earnings_prev_7d);
        const prevReserves = Math.max(0, reserves - reservesNet7d);
        const reservesDelta = computeWeeklyDelta(reserves, prevReserves);

        return success(res, "Dashboard stats retrieved", [
            { id: "total-bookings", label: "Total Bookings", value: String(rides.total), icon: "bookings", to: "/booking-history/cab", ...bookingsDelta },
            { id: "total-drivers", label: "Active Drivers", value: String(drivers), icon: "drivers", to: "/drivers/all", ...driversDelta },
            { id: "total-customers", label: "Total Customers", value: String(customers), icon: "customers", to: "/customers", ...customersDelta },
            { id: "platform-earnings", label: "Platform Earnings", value: money(rides.earnings), icon: "earnings", to: "/booking-history/cab", ...earningsDelta },
            { id: "wallet-reserves", label: "Wallet Reserves", value: money(reserves), icon: "wallet", to: "/services/payout-requests", ...reservesDelta }
        ]);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// GET /api/v1/admin/dashboard/monthly-earnings
router.get("/admin/dashboard/monthly-earnings", adminAuthMiddleware, async (req, res) => {
    try {
        let filterYear = null;
        if (req.query.year !== undefined && req.query.year !== "") {
            const parsedYear = Number(req.query.year);
            if (!Number.isInteger(parsedYear) || parsedYear < 2000 || parsedYear > 2100) {
                return error(res, "year must be a valid 4-digit calendar year", 400);
            }
            filterYear = parsedYear;
        }

        const result = await db.query(
            `WITH bounds AS (
                SELECT date_trunc('year', MIN(completed_at)) AS first_year_start,
                       (GREATEST(
                           date_trunc('year', MAX(completed_at)),
                           date_trunc('year', CURRENT_TIMESTAMP)
                       ) + interval '11 months') AS last_month_start
                FROM rides
                WHERE status = 'completed' AND completed_at IS NOT NULL
            ),
            months AS (
                SELECT generate_series(first_year_start, last_month_start, interval '1 month') AS month_start
                FROM bounds
                WHERE first_year_start IS NOT NULL
            ),
            agg AS (
                SELECT date_trunc('month', completed_at) AS month_start,
                       count(*)::int AS rides,
                       coalesce(sum(agreed_fare), 0) AS value
                FROM rides
                WHERE status = 'completed' AND completed_at IS NOT NULL
                GROUP BY 1
            )
            SELECT to_char(m.month_start, 'Mon') AS month,
                   to_char(m.month_start, 'Mon YY') AS full_month,
                   to_char(m.month_start, 'YYYY-MM') AS month_key,
                   EXTRACT(YEAR FROM m.month_start)::int AS year,
                   EXTRACT(MONTH FROM m.month_start)::int AS month_number,
                   coalesce(a.value, 0) AS value,
                   coalesce(a.rides, 0)::int AS rides
            FROM months m
            LEFT JOIN agg a ON a.month_start = m.month_start
            WHERE ($1::int IS NULL OR EXTRACT(YEAR FROM m.month_start)::int = $1::int)
            ORDER BY m.month_start ASC`,
            [filterYear]
        );
        return success(res, "Monthly earnings retrieved", result.rows.map((row) => ({
            month: row.month,
            full_month: row.full_month,
            month_key: row.month_key,
            year: Number(row.year),
            month_number: Number(row.month_number),
            value: Number(row.value),
            rides: Number(row.rides || 0)
        })));
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// GET /api/v1/admin/dashboard/ongoing-rides — active rides for the dashboard Live Ride Map
router.get("/admin/dashboard/ongoing-rides", adminAuthMiddleware, async (req, res) => {
    try {
        const rides = (await db.query(
            `SELECT id, order_id, service_type, status, driver_user_id, passenger_user_id,
                    pickup_address, pickup_latitude, pickup_longitude,
                    destination_address, destination_latitude, destination_longitude,
                    agreed_fare, passenger_proposed_fare, created_at, started_at
             FROM rides
             WHERE status IN ('accepted', 'arrived', 'ongoing')
             ORDER BY created_at DESC
             LIMIT 100`
        )).rows;

        const enriched = await attachDriverSummaries(rides);

        const passengerIds = [...new Set(
            rides.map((ride) => (ride.passenger_user_id ? normalizeUuid(ride.passenger_user_id) : "")).filter(Boolean)
        )];
        const passengers = await findUsersContactsByIds(passengerIds);

        const driverIds = [...new Set(
            rides.map((ride) => (ride.driver_user_id ? normalizeUuid(ride.driver_user_id) : "")).filter(Boolean)
        )];
        const locations = Object.fromEntries(
            await Promise.all(driverIds.map(async (id) => [id, await fetchDriverLocation(id)]))
        );

        const data = enriched.map((ride) => {
            const driverId = ride.driver_user_id ? normalizeUuid(ride.driver_user_id) : "";
            const passengerId = ride.passenger_user_id ? normalizeUuid(ride.passenger_user_id) : "";
            const location = driverId ? locations[driverId] : null;
            const passenger = passengerId ? passengers[passengerId] : null;

            return {
                id: ride.id,
                order_id: ride.order_id,
                service_type: ride.service_type,
                status: ride.status,
                pickup: {
                    address: ride.pickup_address,
                    latitude: ride.pickup_latitude != null ? Number(ride.pickup_latitude) : null,
                    longitude: ride.pickup_longitude != null ? Number(ride.pickup_longitude) : null
                },
                dropoff: {
                    address: ride.destination_address,
                    latitude: ride.destination_latitude != null ? Number(ride.destination_latitude) : null,
                    longitude: ride.destination_longitude != null ? Number(ride.destination_longitude) : null
                },
                fare: ride.agreed_fare != null ? Number(ride.agreed_fare) : Number(ride.passenger_proposed_fare || 0),
                created_at: ride.created_at,
                started_at: ride.started_at,
                driver: ride.driver ? {
                    id: ride.driver.id,
                    full_name: ride.driver.full_name,
                    avatar_url: ride.driver.avatar_url,
                    rating_avg: ride.driver.rating_avg
                } : null,
                vehicle: ride.vehicle ? {
                    brand_name: ride.vehicle.brand_name,
                    model_name: ride.vehicle.model_name,
                    license_plate: ride.vehicle.license_plate,
                    vehicle_type_title: ride.vehicle.vehicle_type_title
                } : null,
                passenger: passenger ? {
                    id: passenger.id,
                    full_name: passenger.full_name
                } : null,
                location: location ? {
                    latitude: location.latitude != null ? Number(location.latitude) : null,
                    longitude: location.longitude != null ? Number(location.longitude) : null,
                    last_ping_at: location.last_ping_at || null
                } : null
            };
        });

        return success(res, "Ongoing rides retrieved", data);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// GET /api/v1/admin/dashboard/ride-types
router.get("/admin/dashboard/ride-types", adminAuthMiddleware, async (req, res) => {
    try {
        const rows = (await db.query(
            `SELECT service_type,
                    count(*)::int AS rides,
                    count(*) FILTER (WHERE status = 'completed')::int AS completed,
                    coalesce(sum(agreed_fare) FILTER (WHERE status = 'completed'), 0) AS total
             FROM rides GROUP BY service_type`
        )).rows;

        const types = [
            { type: "cab", id: "cab", label: "Cab", tone: "blue" },
            { type: "city_to_city", id: "city-to-city", label: "City to City", tone: "violet" },
            { type: "rental", id: "rental", label: "Rental", tone: "green" },
            { type: "parcel", id: "parcel", label: "Parcel", tone: "amber" },
            { type: "freight", id: "freight", label: "Freight", tone: "red" }
        ];
        const grand = rows.reduce((sum, row) => sum + Number(row.total), 0) || 1;
        const byType = new Map(rows.map((row) => [row.service_type, row]));

        return success(res, "Ride type earnings retrieved", types.map(({ type, id, label, tone }) => {
            const row = byType.get(type);
            const total = Number(row?.total || 0);
            return {
                id,
                service_type: type,
                label,
                value: `Rs ${total.toLocaleString()}`,
                rides: Number(row?.rides || 0),
                completed: Number(row?.completed || 0),
                tone,
                percent: Math.round((total * 100) / grand)
            };
        }));
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// GET /api/v1/admin/bookings/:type (cab | city-to-city | parcel | freight | rental)
const BOOKING_TYPES = { cab: "cab", "city-to-city": "city_to_city", parcel: "parcel", freight: "freight", rental: "rental" };
Object.entries(BOOKING_TYPES).forEach(([slug, enumValue]) => {
    router.get(`/admin/bookings/${slug}`, adminAuthMiddleware, async (req, res) => {
        try {
            const limit = parseInt(req.query.limit, 10) || 500;
            if (slug === "city-to-city") {
                const result = await db.query(
                    `SELECT r.*,
                            c2c.ride_type,
                            c2c.travel_date,
                            c2c.departure_time_window,
                            c2c.seats_requested,
                            c2c.seats_total_available,
                            c2c.seats_reserved,
                            c2c.seats_remaining,
                            c2c.price_per_seat,
                            c2c.pricing_source,
                            c2c.toll_mode,
                            c2c.toll_amount,
                            c2c.estimated_fare_total,
                            oc.name AS origin_city_name,
                            dc.name AS destination_city_name
                     FROM rides r
                     LEFT JOIN city_to_city_details c2c ON c2c.ride_id = r.id
                     LEFT JOIN intercity_cities oc ON oc.id = c2c.origin_city_id
                     LEFT JOIN intercity_cities dc ON dc.id = c2c.destination_city_id
                     WHERE r.service_type = $1
                     ORDER BY r.created_at DESC
                     LIMIT $2`,
                    [enumValue, limit]
                );
                const userIds = [];
                for (const r of result.rows) {
                    if (r.passenger_user_id) userIds.push(r.passenger_user_id);
                    if (r.driver_user_id) userIds.push(r.driver_user_id);
                }
                const usersById = {};
                if (userIds.length > 0) {
                    try {
                        const uRes = await identityDb.query(
                            "SELECT id, full_name FROM users WHERE id = ANY($1::uuid[])",
                            [userIds]
                        );
                        for (const u of uRes.rows) {
                            usersById[String(u.id).toLowerCase()] = u.full_name;
                        }
                    } catch { /* fallback cleanly */ }
                }
                const data = result.rows.map((row) => ({
                    ...row,
                    orderId: row.order_id,
                    date: row.created_at,
                    customer: (row.passenger_user_id && usersById[String(row.passenger_user_id).toLowerCase()]) || row.pickup_address,
                    driver: (row.driver_user_id && usersById[String(row.driver_user_id).toLowerCase()]) || row.driver_user_id || "—",
                    vehicle: row.vehicle_type_code ? String(row.vehicle_type_code).replace(/\b\w/g, (c) => c.toUpperCase()) : "—",
                    capacity: row.seats_total_available != null ? `${row.seats_total_available} Seats` : "—",
                    rideType: row.ride_type ? `City to City ${String(row.ride_type).replace(/\b\w/g, (c) => c.toUpperCase())}` : "—",
                    total: row.agreed_fare ?? row.passenger_proposed_fare,
                    rideStatus: String(row.status || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
                    paymentStatus: row.payment_status
                        ? String(row.payment_status).replace(/\b\w/g, (c) => c.toUpperCase())
                        : (row.status === "completed" ? "Paid" : "Pending"),
                    serviceType: slug,
                    pickup: row.origin_city_name || row.pickup_address,
                    dropoff: row.destination_city_name || row.destination_address,
                    paymentMethod: row.payment_method
                        ? String(row.payment_method).replace(/\b\w/g, (c) => c.toUpperCase())
                        : "Cash"
                }));
                return success(res, "Bookings retrieved", data);
            }

            if (slug === "cab") {
                const result = await db.query(
                    `SELECT r.*,
                            cbd.zone_name AS cab_zone_name,
                            cbd.pricing_source AS cab_pricing_source,
                            cbd.recommended_fare AS cab_recommended_fare,
                            cbd.min_allowed_fare AS cab_min_allowed_fare,
                            cbd.surge_multiplier AS cab_surge_multiplier,
                            cbd.night_surcharge_applied AS cab_night_surcharge_applied,
                            oz.name AS operational_zone_name
                     FROM rides r
                     LEFT JOIN cab_booking_details cbd ON cbd.ride_id = r.id
                     LEFT JOIN operational_zones oz ON oz.id = COALESCE(cbd.zone_id, r.zone_id)
                     WHERE r.service_type = $1
                     ORDER BY r.created_at DESC
                     LIMIT $2`,
                    [enumValue, limit]
                );
                const userIds = [];
                for (const r of result.rows) {
                    if (r.passenger_user_id) userIds.push(r.passenger_user_id);
                    if (r.driver_user_id) userIds.push(r.driver_user_id);
                }
                const usersById = {};
                const vehiclesByCode = {};
                if (userIds.length > 0) {
                    try {
                        const uRes = await identityDb.query(
                            "SELECT id, full_name FROM users WHERE id = ANY($1::uuid[])",
                            [userIds]
                        );
                        for (const u of uRes.rows) {
                            usersById[String(u.id).toLowerCase()] = u.full_name;
                        }
                    } catch { /* fallback cleanly when identity DB is unavailable */ }
                }
                try {
                    const vtRes = await identityDb.query(
                        "SELECT LOWER(TRIM(code)) AS code, title, seating_capacity FROM vehicle_types"
                    );
                    for (const vt of vtRes.rows) {
                        vehiclesByCode[vt.code] = vt;
                    }
                } catch { /* fallback cleanly when identity DB is unavailable */ }

                const data = result.rows.map((row) => {
                    const codeKey = row.vehicle_type_code ? String(row.vehicle_type_code).trim().toLowerCase() : "";
                    const vt = codeKey ? vehiclesByCode[codeKey] : null;
                    const seatLabel = vt?.seating_capacity != null
                        ? `${vt.seating_capacity} ${Number(vt.seating_capacity) === 1 ? "Seat" : "Seats"}`
                        : "—";
                    return {
                        ...row,
                        orderId: row.order_id,
                        date: row.created_at,
                        customer: (row.passenger_user_id && usersById[String(row.passenger_user_id).toLowerCase()]) || row.pickup_address,
                        driver: (row.driver_user_id && usersById[String(row.driver_user_id).toLowerCase()]) || row.driver_user_id || "—",
                        vehicle: vt?.title || (row.vehicle_type_code ? String(row.vehicle_type_code).replace(/\b\w/g, (c) => c.toUpperCase()) : "—"),
                        capacity: seatLabel,
                        vehicleCapacity: vt?.seating_capacity ?? null,
                        zoneName: row.cab_zone_name || row.operational_zone_name || "Default Citywide",
                        recommendedFare: row.cab_recommended_fare != null ? Number(row.cab_recommended_fare) : null,
                        total: row.agreed_fare ?? row.passenger_proposed_fare,
                        rideStatus: String(row.status || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
                        paymentStatus: row.payment_status
                            ? String(row.payment_status).replace(/\b\w/g, (c) => c.toUpperCase())
                            : (row.status === "completed" ? "Paid" : "Pending"),
                        serviceType: slug,
                        pickup: row.pickup_address,
                        dropoff: row.destination_address,
                        paymentMethod: row.payment_method || "cash"
                    };
                });
                return success(res, "Bookings retrieved", data);
            }

            if (slug === "parcel") {
                const result = await db.query(
                    `SELECT r.*,
                            pbd.sender_name,
                            pbd.sender_phone_masked,
                            pbd.receiver_name,
                            pbd.receiver_phone_masked,
                            pbd.delivery_mode,
                            pbd.weight_tier,
                            pbd.weight_kg,
                            pbd.item_category,
                            pbd.is_fragile,
                            pbd.receiver_pays,
                            pbd.payment_responsibility,
                            pbd.cod_amount,
                            pbd.cod_collected,
                            pbd.delivery_status,
                            pbd.delivery_attempt_count,
                            pbd.max_delivery_attempts,
                            pbd.zone_name AS parcel_zone_name,
                            pbd.recommended_fare AS parcel_recommended_fare,
                            oz.name AS operational_zone_name
                     FROM rides r
                     LEFT JOIN parcel_booking_details pbd ON pbd.ride_id = r.id
                     LEFT JOIN operational_zones oz ON oz.id = COALESCE(pbd.zone_id, r.zone_id)
                     WHERE r.service_type = $1
                     ORDER BY r.created_at DESC
                     LIMIT $2`,
                    [enumValue, limit]
                );
                const userIds = [];
                for (const r of result.rows) {
                    if (r.passenger_user_id) userIds.push(r.passenger_user_id);
                    if (r.driver_user_id) userIds.push(r.driver_user_id);
                }
                const usersById = {};
                const vehiclesByCode = {};
                if (userIds.length > 0) {
                    try {
                        const uRes = await identityDb.query(
                            "SELECT id, full_name FROM users WHERE id = ANY($1::uuid[])",
                            [userIds]
                        );
                        for (const u of uRes.rows) {
                            usersById[String(u.id).toLowerCase()] = u.full_name;
                        }
                    } catch { /* fallback cleanly when identity DB is unavailable */ }
                }
                try {
                    const vtRes = await identityDb.query(
                        "SELECT LOWER(TRIM(code)) AS code, title, max_weight_kg FROM vehicle_types"
                    );
                    for (const vt of vtRes.rows) {
                        vehiclesByCode[vt.code] = vt;
                    }
                } catch { /* fallback cleanly when identity DB is unavailable */ }

                const data = result.rows.map((row) => {
                    const codeKey = row.vehicle_type_code ? String(row.vehicle_type_code).trim().toLowerCase() : "";
                    const vt = codeKey ? vehiclesByCode[codeKey] : null;
                    const weightTierLabel = row.weight_tier
                        ? String(row.weight_tier).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
                        : "—";
                    const deliveryStatusLabel = row.delivery_status
                        ? String(row.delivery_status).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
                        : "Pending Pickup";
                    const payerLabel = row.receiver_pays ? "Receiver (COD)" : "Sender";
                    const pm = row.payment_method
                        ? String(row.payment_method).replace(/\b\w/g, (c) => c.toUpperCase())
                        : "Cash";
                    return {
                        ...row,
                        orderId: row.order_id,
                        date: row.created_at,
                        customer: row.sender_name || (row.passenger_user_id && usersById[String(row.passenger_user_id).toLowerCase()]) || row.pickup_address,
                        receiverName: row.receiver_name || "—",
                        driver: (row.driver_user_id && usersById[String(row.driver_user_id).toLowerCase()]) || row.driver_user_id || "—",
                        vehicle: vt?.title || (row.vehicle_type_code ? String(row.vehicle_type_code).replace(/\b\w/g, (c) => c.toUpperCase()) : "—"),
                        weightTier: weightTierLabel,
                        weightKg: row.weight_kg != null ? Number(row.weight_kg) : null,
                        deliveryStatus: deliveryStatusLabel,
                        payerLabel,
                        zoneName: row.parcel_zone_name || row.operational_zone_name || "Default Citywide",
                        recommendedFare: row.parcel_recommended_fare != null ? Number(row.parcel_recommended_fare) : null,
                        total: row.agreed_fare ?? row.passenger_proposed_fare,
                        rideStatus: String(row.status || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
                        paymentStatus: row.receiver_pays && !row.cod_collected && row.status !== "completed"
                            ? "COD Pending"
                            : (row.payment_status
                                ? String(row.payment_status).replace(/\b\w/g, (c) => c.toUpperCase())
                                : (row.status === "completed" ? "Paid" : "Pending")),
                        serviceType: slug,
                        pickup: row.pickup_address,
                        dropoff: row.destination_address,
                        paymentMethod: pm
                    };
                });
                return success(res, "Bookings retrieved", data);
            }

            if (slug === "rental") {
                const result = await db.query(
                    `SELECT r.*,
                            rbd.package_id,
                            COALESCE(rbd.package_title, rp.title) AS package_title,
                            rbd.with_driver,
                            rbd.booked_hours,
                            COALESCE(rbd.base_fare, rp.base_fare) AS package_base_fare,
                            COALESCE(rbd.included_hours, rp.included_hours) AS package_included_hours,
                            COALESCE(rbd.included_distance_km, rp.included_distance_km) AS package_included_distance_km,
                            rbd.elapsed_hours,
                            rbd.elapsed_distance_km,
                            rbd.overtime_hours,
                            rbd.extra_distance_km,
                            rbd.overtime_surcharge
                     FROM rides r
                     LEFT JOIN rental_booking_details rbd ON rbd.ride_id = r.id
                     LEFT JOIN rental_packages rp ON rp.id = rbd.package_id
                     WHERE r.service_type = $1
                     ORDER BY r.created_at DESC
                     LIMIT $2`,
                    [enumValue, limit]
                );
                const userIds = [];
                for (const r of result.rows) {
                    if (r.passenger_user_id) userIds.push(r.passenger_user_id);
                    if (r.driver_user_id) userIds.push(r.driver_user_id);
                }
                const usersById = {};
                const vehiclesByCode = {};
                if (userIds.length > 0) {
                    try {
                        const uRes = await identityDb.query(
                            "SELECT id, full_name FROM users WHERE id = ANY($1::uuid[])",
                            [userIds]
                        );
                        for (const u of uRes.rows) {
                            usersById[String(u.id).toLowerCase()] = u.full_name;
                        }
                    } catch { /* fallback cleanly when identity DB is unavailable */ }
                }
                try {
                    const vtRes = await identityDb.query(
                        "SELECT LOWER(TRIM(code)) AS code, title, seating_capacity FROM vehicle_types"
                    );
                    for (const vt of vtRes.rows) {
                        vehiclesByCode[vt.code] = vt;
                    }
                } catch { /* fallback cleanly when identity DB is unavailable */ }

                const data = result.rows.map((row) => {
                    const codeKey = row.vehicle_type_code ? String(row.vehicle_type_code).trim().toLowerCase() : "";
                    const vt = codeKey ? vehiclesByCode[codeKey] : null;
                    const seatLabel = vt?.seating_capacity != null
                        ? `${vt.seating_capacity} ${Number(vt.seating_capacity) === 1 ? "Seat" : "Seats"}`
                        : "—";
                    const driverMode = row.with_driver === false ? "Self-Drive" : "With Driver";
                    const pm = row.payment_method
                        ? String(row.payment_method).replace(/\b\w/g, (c) => c.toUpperCase())
                        : "Cash";
                    return {
                        ...row,
                        orderId: row.order_id,
                        date: row.created_at,
                        customer: (row.passenger_user_id && usersById[String(row.passenger_user_id).toLowerCase()]) || row.pickup_address,
                        driver: (row.driver_user_id && usersById[String(row.driver_user_id).toLowerCase()]) || row.driver_user_id || "—",
                        vehicle: vt?.title || (row.vehicle_type_code ? String(row.vehicle_type_code).replace(/\b\w/g, (c) => c.toUpperCase()) : "—"),
                        capacity: seatLabel,
                        vehicleCapacity: vt?.seating_capacity ?? null,
                        package: row.package_title || (row.booked_hours ? `${row.booked_hours} hrs Package` : "—"),
                        driverMode,
                        total: row.agreed_fare ?? row.passenger_proposed_fare,
                        rideStatus: String(row.status || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
                        paymentStatus: row.payment_status
                            ? String(row.payment_status).replace(/\b\w/g, (c) => c.toUpperCase())
                            : (row.status === "completed" ? "Paid" : "Pending"),
                        serviceType: slug,
                        pickup: row.pickup_address,
                        dropoff: row.destination_address || "Open-ended / Return to Pickup",
                        paymentMethod: pm
                    };
                });
                return success(res, "Bookings retrieved", data);
            }

            if (slug === "freight") {
                const result = await db.query(
                    `SELECT r.*,
                            fbd.vehicle_category,
                            fbd.vehicle_base_charge,
                            fbd.loaders_count,
                            fbd.loaders_charge,
                            fbd.cargo_description,
                            fbd.cargo_type,
                            fbd.weight_kg,
                            fbd.dimensions_cm,
                            fbd.packages_count,
                            fbd.pickup_urgency,
                            fbd.closed_body_required,
                            fbd.passenger_assist_ride,
                            fbd.sender_name,
                            fbd.receiver_name,
                            fbd.receiver_pays,
                            fbd.cod_amount,
                            fbd.cod_collected,
                            fbd.freight_status,
                            fbd.zone_name AS freight_zone_name,
                            fbd.recommended_fare AS freight_recommended_fare,
                            oz.name AS operational_zone_name
                     FROM rides r
                     LEFT JOIN freight_booking_details fbd ON fbd.ride_id = r.id
                     LEFT JOIN operational_zones oz ON oz.id = COALESCE(fbd.zone_id, r.zone_id)
                     WHERE r.service_type = $1
                     ORDER BY r.created_at DESC
                     LIMIT $2`,
                    [enumValue, limit]
                );
                const userIds = [];
                for (const r of result.rows) {
                    if (r.passenger_user_id) userIds.push(r.passenger_user_id);
                    if (r.driver_user_id) userIds.push(r.driver_user_id);
                }
                const usersById = {};
                const vehiclesByCode = {};
                if (userIds.length > 0) {
                    try {
                        const uRes = await identityDb.query(
                            "SELECT id, full_name FROM users WHERE id = ANY($1::uuid[])",
                            [userIds]
                        );
                        for (const u of uRes.rows) {
                            usersById[String(u.id).toLowerCase()] = u.full_name;
                        }
                    } catch { /* fallback cleanly when identity DB is unavailable */ }
                }
                try {
                    const vtRes = await identityDb.query(
                        "SELECT LOWER(TRIM(code)) AS code, title, max_weight_kg FROM vehicle_types"
                    );
                    for (const vt of vtRes.rows) {
                        vehiclesByCode[vt.code] = vt;
                    }
                } catch { /* fallback cleanly when identity DB is unavailable */ }

                const data = result.rows.map((row) => {
                    const codeKey = row.vehicle_type_code ? String(row.vehicle_type_code).trim().toLowerCase() : "";
                    const catKey = row.vehicle_category ? String(row.vehicle_category).trim().toLowerCase() : "";
                    const vt = (codeKey && vehiclesByCode[codeKey]) || (catKey && vehiclesByCode[catKey]) || null;
                    const categoryLabel = vt?.title
                        || String(row.vehicle_category || row.vehicle_type_code || "—")
                            .replace(/_/g, " ")
                            .replace(/\b\w/g, (c) => c.toUpperCase());
                    const loadersNum = Number(row.loaders_count ?? 0);
                    const loadersLabel = `${loadersNum} ${loadersNum === 1 ? "Loader" : "Loaders"}`;
                    const freightStatusLabel = row.freight_status
                        ? String(row.freight_status).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
                        : "Pending Pickup";
                    const payerLabel = row.receiver_pays ? "Receiver Pays (COD)" : "Sender Pays";
                    const pm = row.payment_method
                        ? String(row.payment_method).replace(/\b\w/g, (c) => c.toUpperCase())
                        : "Cash";
                    return {
                        ...row,
                        orderId: row.order_id,
                        date: row.created_at,
                        customer: row.sender_name || (row.passenger_user_id && usersById[String(row.passenger_user_id).toLowerCase()]) || row.pickup_address,
                        receiverName: row.receiver_name || "—",
                        driver: (row.driver_user_id && usersById[String(row.driver_user_id).toLowerCase()]) || row.driver_user_id || "—",
                        vehicle: categoryLabel,
                        vehicleCharge: row.vehicle_base_charge != null ? Number(row.vehicle_base_charge) : null,
                        loaders: loadersLabel,
                        loaderCharge: row.loaders_charge != null ? Number(row.loaders_charge) : 0,
                        weightKg: row.weight_kg != null ? `${Number(row.weight_kg)} kg` : "—",
                        cargo: row.cargo_description || "—",
                        freightStatus: freightStatusLabel,
                        payerLabel,
                        zoneName: row.freight_zone_name || row.operational_zone_name || "Default Citywide",
                        recommendedFare: row.freight_recommended_fare != null ? Number(row.freight_recommended_fare) : null,
                        total: row.agreed_fare ?? row.passenger_proposed_fare,
                        rideStatus: String(row.status || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
                        paymentStatus: row.receiver_pays && !row.cod_collected && row.status !== "completed"
                            ? "COD Pending"
                            : (row.payment_status
                                ? String(row.payment_status).replace(/\b\w/g, (c) => c.toUpperCase())
                                : (row.status === "completed" ? "Paid" : "Pending")),
                        serviceType: slug,
                        pickup: row.pickup_address,
                        drop: row.destination_address,
                        dropoff: row.destination_address,
                        paymentMethod: pm
                    };
                });
                return success(res, "Bookings retrieved", data);
            }

            const result = await db.query(
                "SELECT * FROM rides WHERE service_type = $1 ORDER BY created_at DESC LIMIT $2",
                [enumValue, limit]
            );
            const data = result.rows.map((row) => ({
                ...row,
                orderId: row.order_id,
                date: row.created_at,
                customer: row.pickup_address,
                driver: row.driver_user_id,
                total: row.agreed_fare,
                rideStatus: String(row.status || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
                serviceType: slug,
                pickup: row.pickup_address,
                dropoff: row.destination_address,
                paymentMethod: "cash"
            }));
            return success(res, "Bookings retrieved", data);
        } catch (err) {
            return error(res, err.message, 500);
        }
    });
});

// Collection delete DELETE /admin/bookings/:type/:id & DELETE /admin/bookings/:id
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.delete("/admin/bookings/:type/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const enumValue = BOOKING_TYPES[req.params.type];
        if (!enumValue) return error(res, "Invalid booking type", 400);
        const bookingId = String(req.params.id || "").trim();
        if (!UUID_REGEX.test(bookingId)) return error(res, "Valid booking ID UUID is required", 400);
        const result = await db.query(
            "DELETE FROM rides WHERE id = $1 AND service_type = $2 RETURNING id",
            [bookingId, enumValue]
        );
        if (!result.rows[0]) return error(res, "Booking not found", 404);
        return success(res, "Booking deleted");
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.delete("/admin/bookings/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const bookingId = String(req.params.id || "").trim();
        if (!UUID_REGEX.test(bookingId)) return error(res, "Valid booking ID UUID is required", 400);
        const result = await db.query("DELETE FROM rides WHERE id = $1 RETURNING id", [bookingId]);
        if (!result.rows[0]) return error(res, "Booking not found", 404);
        return success(res, "Booking deleted");
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// Support ticket actions (accept / messages / delete)
router.post("/admin/support/tickets/:id/accept", adminAuthMiddleware, async (req, res) => {
    try {
        const agentId = req.admin ? req.admin.user_id : null;
        const result = await db.query(
            `UPDATE support_tickets SET status = 'active', assigned_agent_id = $2, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1 RETURNING *`,
            [req.params.id, agentId]
        );
        if (!result.rows[0]) return error(res, "Ticket not found", 404);
        return success(res, "Ticket accepted", result.rows[0]);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.get("/admin/support/tickets/:id/messages", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query(
            "SELECT * FROM support_ticket_messages WHERE ticket_id = $1 ORDER BY created_at ASC",
            [req.params.id]
        );
        return success(res, "Messages retrieved", result.rows);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.post("/admin/support/tickets/:id/messages", adminAuthMiddleware, async (req, res) => {
    try {
        const text = (req.body && (req.body.text || req.body.message_text)) || "";
        if (!text.trim()) return error(res, "Message text is required", 400);
        const ticketRes = await db.query("SELECT id FROM support_tickets WHERE id = $1", [req.params.id]);
        if (!ticketRes.rows[0]) return error(res, "Ticket not found", 404);
        const senderId = req.admin ? (req.admin.user_id || req.admin.id || "00000000-0000-0000-0000-000000000000") : "00000000-0000-0000-0000-000000000000";
        const result = await db.query(
            `INSERT INTO support_ticket_messages (ticket_id, sender_user_id, sender_type, message_text)
             VALUES ($1, $2, 'agent', $3) RETURNING *`,
            [req.params.id, senderId, text.trim()]
        );
        return success(res, "Message sent", result.rows[0], 201);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.delete("/admin/support/tickets/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query("DELETE FROM support_tickets WHERE id = $1 RETURNING id", [req.params.id]);
        if (!result.rows[0]) return error(res, "Ticket not found", 404);
        return success(res, "Ticket deleted");
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// GET /api/v1/admin/dispatch/logs
router.get("/admin/dispatch/logs", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query(
            `SELECT id, order_id, service_type, status, pickup_address, destination_address, created_at
             FROM rides ORDER BY created_at DESC LIMIT 100`
        );
        const label = (value) => String(value || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
        const logs = result.rows.map((row) => ({
            id: row.id,
            orderId: row.order_id,
            serviceType: row.service_type,
            type: label(row.service_type),
            status: label(row.status),
            pickup: row.pickup_address,
            dropoff: row.destination_address,
            period: new Date(row.created_at).toDateString() === new Date().toDateString() ? "today" : "older",
            createdAt: row.created_at
        }));
        return success(res, "Dispatch logs retrieved", logs);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

const { ensureRideSettingsColumns } = require("../utils/rideSettings");

// GET /api/v1/admin/settings/ride — offer timeout, search timer & driver ride rules
router.get("/admin/settings/ride", adminAuthMiddleware, async (req, res) => {
    try {
        await ensureRideSettingsColumns();
        const result = await db.query(
            `SELECT offer_timeout_seconds, search_timer_seconds,
                    driver_search_radius_km, min_accept_amount, min_bid_below_zone_percent,
                    require_document_verification, auto_approve_drivers, updated_at
             FROM ride_settings ORDER BY updated_at DESC LIMIT 1`
        );
        return success(
            res,
            "Ride settings retrieved",
            result.rows[0] || {
                offer_timeout_seconds: "",
                search_timer_seconds: "",
                driver_search_radius_km: 0,
                min_accept_amount: 0,
                min_bid_below_zone_percent: 0,
                require_document_verification: true,
                auto_approve_drivers: false
            }
        );
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// PUT /api/v1/admin/settings/ride
router.put("/admin/settings/ride", adminAuthMiddleware, async (req, res) => {
    try {
        await ensureRideSettingsColumns();
        const body = req.body || {};
        const offerTimeout = Number(body.offer_timeout_seconds);
        const searchTimer = Number(body.search_timer_seconds);
        const radiusKm = body.driver_search_radius_km != null ? Number(body.driver_search_radius_km) : 0;
        const minAccept = body.min_accept_amount != null ? Number(body.min_accept_amount) : 0;
        const minBidBelowPct = body.min_bid_below_zone_percent != null ? Number(body.min_bid_below_zone_percent) : 0;
        const requireDoc = body.require_document_verification !== undefined ? Boolean(body.require_document_verification) : true;
        const autoApprove = body.auto_approve_drivers !== undefined ? Boolean(body.auto_approve_drivers) : false;

        if (!Number.isInteger(offerTimeout) || offerTimeout <= 0 || !Number.isInteger(searchTimer) || searchTimer <= 0) {
            return error(res, "offer_timeout_seconds and search_timer_seconds must be positive integers", 400);
        }
        if (!Number.isFinite(radiusKm) || radiusKm < 0 || !Number.isFinite(minAccept) || minAccept < 0 || !Number.isFinite(minBidBelowPct) || minBidBelowPct < 0 || minBidBelowPct > 100) {
            return error(res, "Invalid radius, minimum fare, or bid below zone percentage", 400);
        }

        const existing = await db.query("SELECT id FROM ride_settings LIMIT 1");
        let result;
        if (existing.rows[0]) {
            result = await db.query(
                `UPDATE ride_settings
                 SET offer_timeout_seconds = $2,
                     search_timer_seconds = $3,
                     driver_search_radius_km = $4,
                     min_accept_amount = $5,
                     min_bid_below_zone_percent = $6,
                     require_document_verification = $7,
                     auto_approve_drivers = $8,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                 RETURNING offer_timeout_seconds, search_timer_seconds, driver_search_radius_km, min_accept_amount, min_bid_below_zone_percent, require_document_verification, auto_approve_drivers, updated_at`,
                [existing.rows[0].id, offerTimeout, searchTimer, radiusKm, minAccept, minBidBelowPct, requireDoc, autoApprove]
            );
        } else {
            result = await db.query(
                `INSERT INTO ride_settings (
                    offer_timeout_seconds, search_timer_seconds, driver_search_radius_km,
                    min_accept_amount, min_bid_below_zone_percent, require_document_verification, auto_approve_drivers
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7)
                 RETURNING offer_timeout_seconds, search_timer_seconds, driver_search_radius_km, min_accept_amount, min_bid_below_zone_percent, require_document_verification, auto_approve_drivers, updated_at`,
                [offerTimeout, searchTimer, radiusKm, minAccept, minBidBelowPct, requireDoc, autoApprove]
            );
        }

        return success(res, "Ride settings saved", result.rows[0]);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

module.exports = router;
