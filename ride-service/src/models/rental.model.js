const db = require("../config/db");
const paymentDb = require("../config/paymentDb");
const ServiceModel = require("./service.model");
const { createHttpError, isValidUuid, normalizeUuid } = require("../utils/validation");
const { round2, normalizeVehicleCode } = require("../services/cabPricing.service");
const { calculateRentalCompletionUsage } = require("../services/rentalPricing.service");

function parseFinite(raw, label) {
    if (raw === "" || raw === null || raw === undefined || typeof raw === "boolean") {
        throw createHttpError(`${label} must be a valid finite number`, 400);
    }
    const num = Number(raw);
    if (!Number.isFinite(num)) {
        throw createHttpError(`${label} must be a valid finite number`, 400);
    }
    return num;
}

function mapPackageRow(row) {
    if (!row) return null;
    return {
        ...row,
        base_fare: Number(row.base_fare || 0),
        included_hours: Number(row.included_hours || 1),
        included_distance_km: Number(row.included_distance_km || 0),
        extra_km_fare: Number(row.extra_km_fare || 0),
        extra_hour_fare: Number(row.extra_hour_fare || 0),
        with_driver_available: row.with_driver_available !== false,
        self_drive_available: Boolean(row.self_drive_available),
        is_active: row.is_active !== false
    };
}

function mapSettingsRow(row, svcRow = null) {
    const serviceEnabled = svcRow ? svcRow.status !== false : (row ? Boolean(row.service_enabled) : true);
    const biddingEnabled = svcRow ? svcRow.bidStatus !== false : (row ? Boolean(row.bidding_enabled) : false);
    return {
        id: row?.id || null,
        singleton_key: "default",
        service_enabled: serviceEnabled,
        bidding_enabled: biddingEnabled,
        search_timer_seconds: Number(row?.search_timer_seconds ?? 120),
        min_booked_hours: Number(row?.min_booked_hours ?? 1),
        max_booked_hours: Number(row?.max_booked_hours ?? 24),
        overtime_grace_minutes: Number(row?.overtime_grace_minutes ?? 10),
        default_min_bid_below_percent: Number(row?.default_min_bid_below_percent ?? 10),
        allow_with_driver: row ? Boolean(row.allow_with_driver) : true,
        allow_self_drive: Boolean(row?.allow_self_drive ?? false),
        require_destination_address: Boolean(row?.require_destination_address ?? false),
        cancellation_free_window_mins: Number(row?.cancellation_free_window_mins ?? 60),
        advance_booking_min_minutes: Number(row?.advance_booking_min_minutes ?? 0),
        allowed_vehicle_codes: Array.isArray(row?.allowed_vehicle_codes)
            ? row.allowed_vehicle_codes
            : ["rikshaw", "car", "premium"],
        updated_at: row?.updated_at || null
    };
}

let tablesEnsured = false;
let ensurePromise = null;

const RentalModel = {
    async ensureTables() {
        if (tablesEnsured) return;
        if (ensurePromise) return ensurePromise;

        ensurePromise = (async () => {
            try {
                await db.query(`
                    CREATE TABLE IF NOT EXISTS rental_settings (
                        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                        singleton_key VARCHAR(20) UNIQUE NOT NULL DEFAULT 'default',
                        service_enabled BOOLEAN NOT NULL DEFAULT TRUE,
                        bidding_enabled BOOLEAN NOT NULL DEFAULT FALSE,
                        search_timer_seconds INT NOT NULL DEFAULT 120 CHECK (search_timer_seconds >= 15 AND search_timer_seconds <= 3600),
                        min_booked_hours INT NOT NULL DEFAULT 1 CHECK (min_booked_hours >= 1 AND min_booked_hours <= 168),
                        max_booked_hours INT NOT NULL DEFAULT 24 CHECK (max_booked_hours >= 1 AND max_booked_hours <= 720),
                        overtime_grace_minutes INT NOT NULL DEFAULT 10 CHECK (overtime_grace_minutes >= 0 AND overtime_grace_minutes <= 120),
                        default_min_bid_below_percent NUMERIC(5, 2) NOT NULL DEFAULT 10.00 CHECK (default_min_bid_below_percent >= 0 AND default_min_bid_below_percent <= 100),
                        allow_with_driver BOOLEAN NOT NULL DEFAULT TRUE,
                        allow_self_drive BOOLEAN NOT NULL DEFAULT FALSE,
                        require_destination_address BOOLEAN NOT NULL DEFAULT FALSE,
                        cancellation_free_window_mins INT NOT NULL DEFAULT 60 CHECK (cancellation_free_window_mins >= 0),
                        advance_booking_min_minutes INT NOT NULL DEFAULT 0 CHECK (advance_booking_min_minutes >= 0),
                        allowed_vehicle_codes JSONB NOT NULL DEFAULT '["rikshaw","car","premium"]'::jsonb,
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    );

                    INSERT INTO rental_settings (singleton_key)
                    VALUES ('default')
                    ON CONFLICT (singleton_key) DO NOTHING;

                    CREATE TABLE IF NOT EXISTS rental_packages (
                        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                        title VARCHAR(100) NOT NULL,
                        description TEXT,
                        vehicle_type_code VARCHAR(30) NOT NULL,
                        base_fare NUMERIC(10, 2) NOT NULL,
                        included_hours INT NOT NULL,
                        included_distance_km INT NOT NULL,
                        extra_km_fare NUMERIC(10, 2) NOT NULL,
                        extra_hour_fare NUMERIC(10, 2) NOT NULL,
                        with_driver_available BOOLEAN NOT NULL DEFAULT TRUE,
                        self_drive_available BOOLEAN NOT NULL DEFAULT FALSE,
                        is_active BOOLEAN DEFAULT TRUE,
                        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                    );

                    ALTER TABLE rental_packages
                        ADD COLUMN IF NOT EXISTS description TEXT,
                        ADD COLUMN IF NOT EXISTS with_driver_available BOOLEAN NOT NULL DEFAULT TRUE,
                        ADD COLUMN IF NOT EXISTS self_drive_available BOOLEAN NOT NULL DEFAULT FALSE,
                        ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;

                    CREATE INDEX IF NOT EXISTS idx_rental_packages_vehicle_active
                        ON rental_packages (LOWER(TRIM(vehicle_type_code)), is_active);

                    ALTER TABLE rental_booking_details
                        ADD COLUMN IF NOT EXISTS package_title VARCHAR(100),
                        ADD COLUMN IF NOT EXISTS base_fare NUMERIC(10, 2),
                        ADD COLUMN IF NOT EXISTS included_hours INT,
                        ADD COLUMN IF NOT EXISTS included_distance_km INT,
                        ADD COLUMN IF NOT EXISTS extra_km_fare NUMERIC(10, 2),
                        ADD COLUMN IF NOT EXISTS extra_hour_fare NUMERIC(10, 2),
                        ADD COLUMN IF NOT EXISTS recommended_fare NUMERIC(10, 2),
                        ADD COLUMN IF NOT EXISTS min_allowed_fare NUMERIC(10, 2),
                        ADD COLUMN IF NOT EXISTS fare_breakdown JSONB,
                        ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
                `);
                tablesEnsured = true;
            } catch (err) {
                console.warn("RentalModel ensureTables warning:", err.message);
            } finally {
                ensurePromise = null;
            }
        })();

        return ensurePromise;
    },

    // --- Settings CRUD ---
    async getSettings(client = db) {
        await this.ensureTables();
        const [settingsRes, svcRow] = await Promise.all([
            client.query("SELECT * FROM rental_settings WHERE singleton_key = 'default' LIMIT 1").catch(() => ({ rows: [] })),
            ServiceModel.findRowByIdentifier("svc-rental", client).catch(() => null)
        ]);
        return mapSettingsRow(settingsRes.rows[0] || null, svcRow ? svcRow.data : null);
    },

    async upsertSettings(payload = {}) {
        await this.ensureTables();
        const existing = await this.getSettings();

        const searchTimer = payload.search_timer_seconds !== undefined
            ? parseInt(parseFinite(payload.search_timer_seconds, "search_timer_seconds"), 10)
            : existing.search_timer_seconds;
        if (searchTimer < 15 || searchTimer > 3600) {
            throw createHttpError("search_timer_seconds must be between 15 and 3600", 400);
        }

        const minHours = payload.min_booked_hours !== undefined
            ? parseInt(parseFinite(payload.min_booked_hours, "min_booked_hours"), 10)
            : existing.min_booked_hours;
        const maxHours = payload.max_booked_hours !== undefined
            ? parseInt(parseFinite(payload.max_booked_hours, "max_booked_hours"), 10)
            : existing.max_booked_hours;
        if (minHours < 1 || minHours > 168) {
            throw createHttpError("min_booked_hours must be between 1 and 168", 400);
        }
        if (maxHours < minHours || maxHours > 720) {
            throw createHttpError("max_booked_hours must be >= min_booked_hours and <= 720", 400);
        }

        const graceMins = payload.overtime_grace_minutes !== undefined
            ? parseInt(parseFinite(payload.overtime_grace_minutes, "overtime_grace_minutes"), 10)
            : existing.overtime_grace_minutes;
        if (graceMins < 0 || graceMins > 120) {
            throw createHttpError("overtime_grace_minutes must be between 0 and 120", 400);
        }

        const defaultMinBidBelow = payload.default_min_bid_below_percent !== undefined
            ? round2(parseFinite(payload.default_min_bid_below_percent, "default_min_bid_below_percent"))
            : existing.default_min_bid_below_percent;
        if (defaultMinBidBelow < 0 || defaultMinBidBelow > 100) {
            throw createHttpError("default_min_bid_below_percent must be between 0 and 100", 400);
        }

        const allowWithDriver = payload.allow_with_driver !== undefined
            ? Boolean(payload.allow_with_driver)
            : existing.allow_with_driver;
        const allowSelfDrive = payload.allow_self_drive !== undefined
            ? Boolean(payload.allow_self_drive)
            : existing.allow_self_drive;
        if (!allowWithDriver && !allowSelfDrive) {
            throw createHttpError("At least one driver mode (allow_with_driver or allow_self_drive) must remain enabled", 400);
        }

        const cancelFreeWindow = payload.cancellation_free_window_mins !== undefined
            ? parseInt(parseFinite(payload.cancellation_free_window_mins, "cancellation_free_window_mins"), 10)
            : existing.cancellation_free_window_mins;
        if (cancelFreeWindow < 0 || cancelFreeWindow > 10080) {
            throw createHttpError("cancellation_free_window_mins must be between 0 and 10080", 400);
        }

        const advanceMinNotice = payload.advance_booking_min_minutes !== undefined
            ? parseInt(parseFinite(payload.advance_booking_min_minutes, "advance_booking_min_minutes"), 10)
            : existing.advance_booking_min_minutes;
        if (advanceMinNotice < 0 || advanceMinNotice > 10080) {
            throw createHttpError("advance_booking_min_minutes must be between 0 and 10080", 400);
        }

        let allowedVehicles = existing.allowed_vehicle_codes;
        if (payload.allowed_vehicle_codes !== undefined) {
            if (!Array.isArray(payload.allowed_vehicle_codes) || payload.allowed_vehicle_codes.length === 0) {
                throw createHttpError("allowed_vehicle_codes must be a non-empty array", 400);
            }
            allowedVehicles = [...new Set(payload.allowed_vehicle_codes.map(normalizeVehicleCode).filter(Boolean))];
            if (allowedVehicles.length === 0) {
                throw createHttpError("allowed_vehicle_codes must contain at least one valid vehicle code", 400);
            }
        }

        const serviceEnabled = payload.service_enabled !== undefined ? Boolean(payload.service_enabled) : existing.service_enabled;
        const biddingEnabled = payload.bidding_enabled !== undefined ? Boolean(payload.bidding_enabled) : existing.bidding_enabled;
        const requireDest = payload.require_destination_address !== undefined
            ? Boolean(payload.require_destination_address)
            : existing.require_destination_address;

        const res = await db.query(
            `INSERT INTO rental_settings (
                singleton_key, service_enabled, bidding_enabled, search_timer_seconds,
                min_booked_hours, max_booked_hours, overtime_grace_minutes,
                default_min_bid_below_percent, allow_with_driver, allow_self_drive,
                require_destination_address, cancellation_free_window_mins,
                advance_booking_min_minutes, allowed_vehicle_codes, updated_at
             ) VALUES (
                'default', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, CURRENT_TIMESTAMP
             )
             ON CONFLICT (singleton_key) DO UPDATE SET
                service_enabled = EXCLUDED.service_enabled,
                bidding_enabled = EXCLUDED.bidding_enabled,
                search_timer_seconds = EXCLUDED.search_timer_seconds,
                min_booked_hours = EXCLUDED.min_booked_hours,
                max_booked_hours = EXCLUDED.max_booked_hours,
                overtime_grace_minutes = EXCLUDED.overtime_grace_minutes,
                default_min_bid_below_percent = EXCLUDED.default_min_bid_below_percent,
                allow_with_driver = EXCLUDED.allow_with_driver,
                allow_self_drive = EXCLUDED.allow_self_drive,
                require_destination_address = EXCLUDED.require_destination_address,
                cancellation_free_window_mins = EXCLUDED.cancellation_free_window_mins,
                advance_booking_min_minutes = EXCLUDED.advance_booking_min_minutes,
                allowed_vehicle_codes = EXCLUDED.allowed_vehicle_codes,
                updated_at = CURRENT_TIMESTAMP
             RETURNING *`,
            [
                serviceEnabled,
                biddingEnabled,
                searchTimer,
                minHours,
                maxHours,
                graceMins,
                defaultMinBidBelow,
                allowWithDriver,
                allowSelfDrive,
                requireDest,
                cancelFreeWindow,
                advanceMinNotice,
                JSON.stringify(allowedVehicles)
            ]
        );

        await ServiceModel.updateService("svc-rental", {
            status: serviceEnabled,
            bidStatus: biddingEnabled
        }).catch(() => {});

        return mapSettingsRow(res.rows[0], { status: serviceEnabled, bidStatus: biddingEnabled });
    },

    // --- Packages CRUD (PostgreSQL rental_packages) ---
    async listPackages({ activeOnly = false, vehicleTypeCode = null } = {}, client = db) {
        await this.ensureTables();
        const params = [];
        const clauses = [];
        if (activeOnly) {
            clauses.push("is_active = TRUE");
        }
        if (vehicleTypeCode) {
            params.push(normalizeVehicleCode(vehicleTypeCode));
            clauses.push(`LOWER(TRIM(vehicle_type_code)) = $${params.length}`);
        }
        const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
        const res = await client.query(
            `SELECT * FROM rental_packages ${whereSql} ORDER BY included_hours ASC, base_fare ASC, created_at ASC`,
            params
        );
        return res.rows.map(mapPackageRow);
    },

    async findPackageById(id, client = db) {
        if (!isValidUuid(id)) return null;
        await this.ensureTables();
        const res = await client.query("SELECT * FROM rental_packages WHERE id = $1 LIMIT 1", [normalizeUuid(id)]);
        return mapPackageRow(res.rows[0] || null);
    },

    parsePackagePayload(payload = {}, existing = null) {
        const title = payload.title !== undefined
            ? String(payload.title || "").trim()
            : (existing?.title || "");
        if (title.length < 2 || title.length > 100) {
            throw createHttpError("Package title is required (2–100 characters)", 400);
        }

        const vehicleCode = normalizeVehicleCode(
            payload.vehicle_type_code ?? payload.vehicleType ?? existing?.vehicle_type_code ?? ""
        );
        if (!vehicleCode) {
            throw createHttpError("vehicle_type_code is required", 400);
        }

        const baseFare = round2(parseFinite(payload.base_fare ?? payload.baseFare ?? existing?.base_fare, "base_fare"));
        const includedHours = parseInt(parseFinite(payload.included_hours ?? payload.includedHours ?? existing?.included_hours, "included_hours"), 10);
        const includedDistance = parseInt(parseFinite(payload.included_distance_km ?? payload.includedDistance ?? existing?.included_distance_km, "included_distance_km"), 10);
        const extraKmFare = round2(parseFinite(payload.extra_km_fare ?? payload.extraKmFare ?? existing?.extra_km_fare ?? 0, "extra_km_fare"));
        const extraHourFare = round2(parseFinite(payload.extra_hour_fare ?? payload.extraHourFare ?? existing?.extra_hour_fare ?? 0, "extra_hour_fare"));

        if (baseFare < 0 || extraKmFare < 0 || extraHourFare < 0) {
            throw createHttpError("Package fares cannot be negative", 400);
        }
        if (!Number.isInteger(includedHours) || includedHours < 1 || includedHours > 168) {
            throw createHttpError("included_hours must be an integer between 1 and 168", 400);
        }
        if (!Number.isInteger(includedDistance) || includedDistance < 0) {
            throw createHttpError("included_distance_km must be a non-negative integer", 400);
        }

        const withDriverAvailable = payload.with_driver_available !== undefined
            ? Boolean(payload.with_driver_available)
            : (existing ? existing.with_driver_available : true);
        const selfDriveAvailable = payload.self_drive_available !== undefined
            ? Boolean(payload.self_drive_available)
            : (existing ? existing.self_drive_available : false);
        if (!withDriverAvailable && !selfDriveAvailable) {
            throw createHttpError("Enable at least one of with_driver_available or self_drive_available", 400);
        }

        const description = payload.description !== undefined
            ? (payload.description ? String(payload.description).trim().slice(0, 500) : null)
            : (existing?.description ?? null);
        const isActive = payload.is_active !== undefined
            ? Boolean(payload.is_active)
            : (existing ? existing.is_active : true);

        return {
            title,
            description,
            vehicle_type_code: vehicleCode,
            base_fare: baseFare,
            included_hours: includedHours,
            included_distance_km: includedDistance,
            extra_km_fare: extraKmFare,
            extra_hour_fare: extraHourFare,
            with_driver_available: withDriverAvailable,
            self_drive_available: selfDriveAvailable,
            is_active: isActive
        };
    },

    async createPackage(payload) {
        await this.ensureTables();
        const data = this.parsePackagePayload(payload);
        const res = await db.query(
            `INSERT INTO rental_packages (
                title, description, vehicle_type_code, base_fare,
                included_hours, included_distance_km, extra_km_fare, extra_hour_fare,
                with_driver_available, self_drive_available, is_active, updated_at
             ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CURRENT_TIMESTAMP
             ) RETURNING *`,
            [
                data.title,
                data.description,
                data.vehicle_type_code,
                data.base_fare,
                data.included_hours,
                data.included_distance_km,
                data.extra_km_fare,
                data.extra_hour_fare,
                data.with_driver_available,
                data.self_drive_available,
                data.is_active
            ]
        );
        return mapPackageRow(res.rows[0]);
    },

    async updatePackage(id, payload) {
        if (!isValidUuid(id)) throw createHttpError("Valid package UUID is required", 400);
        const existing = await this.findPackageById(id);
        if (!existing) throw createHttpError("Rental package not found", 404);

        const data = this.parsePackagePayload(payload, existing);
        const res = await db.query(
            `UPDATE rental_packages
             SET title = $2,
                 description = $3,
                 vehicle_type_code = $4,
                 base_fare = $5,
                 included_hours = $6,
                 included_distance_km = $7,
                 extra_km_fare = $8,
                 extra_hour_fare = $9,
                 with_driver_available = $10,
                 self_drive_available = $11,
                 is_active = $12,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING *`,
            [
                normalizeUuid(id),
                data.title,
                data.description,
                data.vehicle_type_code,
                data.base_fare,
                data.included_hours,
                data.included_distance_km,
                data.extra_km_fare,
                data.extra_hour_fare,
                data.with_driver_available,
                data.self_drive_available,
                data.is_active
            ]
        );
        return mapPackageRow(res.rows[0]);
    },

    async deletePackage(id) {
        if (!isValidUuid(id)) throw createHttpError("Valid package UUID is required", 400);
        await this.ensureTables();
        try {
            const res = await db.query("DELETE FROM rental_packages WHERE id = $1 RETURNING id", [normalizeUuid(id)]);
            if (!res.rows[0]) throw createHttpError("Rental package not found", 404);
            return true;
        } catch (err) {
            if (err.code === "23503") {
                throw createHttpError(
                    "Cannot delete Rental package referenced by existing bookings; mark it inactive instead",
                    409
                );
            }
            throw err;
        }
    },

    // --- Rental Booking Details & Usage Settlement ---
    async saveRentalBookingDetails(rideId, details, client = db) {
        const res = await client.query(
            `INSERT INTO rental_booking_details (
                ride_id, package_id, package_title, with_driver, booked_hours,
                base_fare, included_hours, included_distance_km, extra_km_fare, extra_hour_fare,
                recommended_fare, min_allowed_fare, fare_breakdown, updated_at
             ) VALUES (
                $1, $2, $3, $4, $5,
                $6, $7, $8, $9, $10,
                $11, $12, $13::jsonb, CURRENT_TIMESTAMP
             ) RETURNING *`,
            [
                normalizeUuid(rideId),
                normalizeUuid(details.package_id),
                details.package_title || null,
                details.with_driver !== false,
                Number(details.booked_hours),
                details.base_fare != null ? round2(details.base_fare) : null,
                details.included_hours != null ? Number(details.included_hours) : null,
                details.included_distance_km != null ? Number(details.included_distance_km) : null,
                details.extra_km_fare != null ? round2(details.extra_km_fare) : null,
                details.extra_hour_fare != null ? round2(details.extra_hour_fare) : null,
                details.recommended_fare != null ? round2(details.recommended_fare) : null,
                details.min_allowed_fare != null ? round2(details.min_allowed_fare) : null,
                details.fare_breakdown ? JSON.stringify(details.fare_breakdown) : null
            ]
        );
        return res.rows[0];
    },

    async getRentalDetails(rideId, client = db) {
        if (!isValidUuid(rideId)) return null;
        const res = await client.query(
            `SELECT rbd.*,
                    COALESCE(rbd.package_title, rp.title) AS package_title,
                    COALESCE(rbd.base_fare, rp.base_fare) AS base_fare,
                    COALESCE(rbd.included_hours, rp.included_hours) AS included_hours,
                    COALESCE(rbd.included_distance_km, rp.included_distance_km) AS included_distance_km,
                    COALESCE(rbd.extra_km_fare, rp.extra_km_fare) AS extra_km_fare,
                    COALESCE(rbd.extra_hour_fare, rp.extra_hour_fare) AS extra_hour_fare
             FROM rental_booking_details rbd
             LEFT JOIN rental_packages rp ON rp.id = rbd.package_id
             WHERE rbd.ride_id = $1
             LIMIT 1`,
            [normalizeUuid(rideId)]
        );
        return res.rows[0] || null;
    },

    async getRentalDetailsByRideIds(rideIds = [], client = db) {
        const cleanIds = [...new Set((rideIds || []).filter(isValidUuid).map(normalizeUuid))];
        if (cleanIds.length === 0) return {};
        const res = await client.query(
            `SELECT rbd.*,
                    COALESCE(rbd.package_title, rp.title) AS package_title,
                    COALESCE(rbd.base_fare, rp.base_fare) AS base_fare,
                    COALESCE(rbd.included_hours, rp.included_hours) AS included_hours,
                    COALESCE(rbd.included_distance_km, rp.included_distance_km) AS included_distance_km,
                    COALESCE(rbd.extra_km_fare, rp.extra_km_fare) AS extra_km_fare,
                    COALESCE(rbd.extra_hour_fare, rp.extra_hour_fare) AS extra_hour_fare
             FROM rental_booking_details rbd
             LEFT JOIN rental_packages rp ON rp.id = rbd.package_id
             WHERE rbd.ride_id = ANY($1::uuid[])`,
            [cleanIds]
        );
        const map = {};
        for (const row of res.rows) {
            map[row.ride_id] = row;
        }
        return map;
    },

    async completeRentalTrip(rideId, driverUserId, { actual_distance_km = null, actual_duration_mins = null } = {}) {
        const normalizedRideId = normalizeUuid(rideId);
        const normalizedDriverId = normalizeUuid(driverUserId);
        const settings = await this.getSettings();

        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            const rideRes = await client.query(
                "SELECT * FROM rides WHERE id = $1 AND driver_user_id = $2 FOR UPDATE",
                [normalizedRideId, normalizedDriverId]
            );
            const ride = rideRes.rows[0];
            if (!ride || ride.status !== "ongoing") {
                await client.query("ROLLBACK");
                return null;
            }

            const rentalRes = await client.query(
                `SELECT rbd.*,
                        COALESCE(rbd.package_title, rp.title) AS package_title,
                        COALESCE(rbd.base_fare, rp.base_fare) AS base_fare,
                        COALESCE(rbd.included_hours, rp.included_hours) AS included_hours,
                        COALESCE(rbd.included_distance_km, rp.included_distance_km) AS included_distance_km,
                        COALESCE(rbd.extra_km_fare, rp.extra_km_fare) AS extra_km_fare,
                        COALESCE(rbd.extra_hour_fare, rp.extra_hour_fare) AS extra_hour_fare
                 FROM rental_booking_details rbd
                 LEFT JOIN rental_packages rp ON rp.id = rbd.package_id
                 WHERE rbd.ride_id = $1
                 FOR UPDATE OF rbd`,
                [normalizedRideId]
            );
            const rentalDetails = rentalRes.rows[0];
            if (!rentalDetails) {
                throw createHttpError("Rental booking details not found", 404);
            }

            const usage = calculateRentalCompletionUsage({
                ride,
                rentalDetails,
                actualDistanceKm: actual_distance_km,
                actualDurationMins: actual_duration_mins,
                rentalSettings: settings
            });

            const baseAgreed = round2(ride.agreed_fare ?? ride.passenger_proposed_fare ?? rentalDetails.recommended_fare ?? 0);
            const finalAgreedFare = round2(baseAgreed + usage.overtime_surcharge);
            const nextPaymentStatus = ride.payment_method === "cash" ? "paid" : (ride.payment_status || "pending");
            const elapsedMins = Math.round(usage.elapsed_hours * 60);

            await client.query(
                "SELECT pg_advisory_xact_lock(hashtext('driver_booking:' || $1::text))",
                [normalizedDriverId]
            );

            const updatedRentalRes = await client.query(
                `UPDATE rental_booking_details
                 SET elapsed_hours = $2,
                     elapsed_distance_km = $3,
                     overtime_hours = $4,
                     extra_distance_km = $5,
                     overtime_surcharge = $6,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE ride_id = $1
                 RETURNING *`,
                [
                    normalizedRideId,
                    usage.elapsed_hours,
                    usage.elapsed_distance_km,
                    usage.overtime_hours,
                    usage.extra_distance_km,
                    usage.overtime_surcharge
                ]
            );

            const updatedRideRes = await client.query(
                `UPDATE rides
                 SET status = 'completed',
                     agreed_fare = $3,
                     actual_distance_km = COALESCE($4, actual_distance_km, estimated_distance_km),
                     actual_duration_mins = COALESCE($5, actual_duration_mins, estimated_duration_mins),
                     payment_status = $6,
                     completed_at = CURRENT_TIMESTAMP,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1 AND driver_user_id = $2 AND status = 'ongoing'
                 RETURNING *`,
                [
                    normalizedRideId,
                    normalizedDriverId,
                    finalAgreedFare,
                    usage.elapsed_distance_km,
                    elapsedMins,
                    nextPaymentStatus
                ]
            );

            try {
                await paymentDb.consumeRideSubscriptionBooking({
                    driverUserId: normalizedDriverId,
                    rideId: normalizedRideId
                });
            } catch (consumeErr) {
                console.warn(`Immediate subscription booking consumption deferred for ride ${normalizedRideId}:`, consumeErr.message);
            }

            await client.query("COMMIT");
            return {
                ride: updatedRideRes.rows[0],
                rental: {
                    ...rentalDetails,
                    ...updatedRentalRes.rows[0]
                },
                usage
            };
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    }
};

module.exports = RentalModel;
