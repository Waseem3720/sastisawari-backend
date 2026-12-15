const { randomUUID } = require("crypto");
const db = require("../config/db");
const { createHttpError, isValidUuid, normalizeUuid } = require("../utils/validation");

const DEFAULT_SERVICES = [
    {
        uuid: "00000000-0000-4000-8000-000000000001",
        data: {
            id: "svc-cab",
            service_key: "svc-cab",
            service_type: "cab",
            title: "Cab / City Ride",
            description: "On-demand intra-city rides across bikes, rickshaws, and cars with live fare bidding.",
            bidStatus: true,
            status: true,
            rideTimeout: true,
            timeout: 5,
            categories: ["Bike", "Rikshaw", "Car", "Premium"],
            zones: [
                {
                    id: "zone-default-cab",
                    name: "Default City Zone",
                    minDistance: 2,
                    minFare: 150,
                    extraKmRate: 35,
                    holdCharge: 10,
                    nightCharge: 50
                }
            ]
        }
    },
    {
        uuid: "00000000-0000-4000-8000-000000000002",
        data: {
            id: "svc-city-to-city",
            service_key: "svc-city-to-city",
            service_type: "city_to_city",
            title: "City to City (Intercity)",
            description: "Scheduled and on-demand intercity travel with shared seat pools and corridor pricing.",
            bidStatus: true,
            status: true,
            rideTimeout: true,
            timeout: 15,
            categories: ["Car", "Premium"],
            zones: [
                {
                    id: "zone-default-city-to-city",
                    name: "Default Intercity Corridor",
                    minDistance: 50,
                    minFare: 1500,
                    extraKmRate: 30,
                    holdCharge: null,
                    nightCharge: null
                }
            ]
        }
    },
    {
        uuid: "00000000-0000-4000-8000-000000000003",
        data: {
            id: "svc-rental",
            service_key: "svc-rental",
            service_type: "rental",
            title: "Vehicle Rental",
            description: "Hourly and multi-hour vehicle rentals with optional driver packages.",
            bidStatus: false,
            status: true,
            rideTimeout: true,
            timeout: 10,
            categories: ["Rikshaw", "Car", "Premium"],
            zones: [
                {
                    id: "zone-default-rental",
                    name: "Default Rental Zone",
                    minDistance: 20,
                    minFare: 2000,
                    extraKmRate: 40,
                    holdCharge: null,
                    nightCharge: null
                }
            ]
        }
    },
    {
        uuid: "00000000-0000-4000-8000-000000000004",
        data: {
            id: "svc-parcel",
            service_key: "svc-parcel",
            service_type: "parcel",
            title: "Parcel / Courier",
            description: "Door-to-door intra-city parcel delivery with 4-digit handover PIN verification.",
            bidStatus: true,
            status: true,
            rideTimeout: true,
            timeout: 5,
            categories: ["Bike", "Car"],
            zones: [
                {
                    id: "zone-default-parcel",
                    name: "Default Courier Zone",
                    minDistance: 3,
                    minFare: 120,
                    extraKmRate: 25,
                    holdCharge: null,
                    nightCharge: null
                }
            ]
        }
    },
    {
        uuid: "00000000-0000-4000-8000-000000000005",
        data: {
            id: "svc-freight",
            service_key: "svc-freight",
            service_type: "freight",
            title: "Freight / Logistics",
            description: "Mini-trucks, closed-body vans, and loaders for heavy cargo transport.",
            bidStatus: true,
            status: true,
            rideTimeout: true,
            timeout: 10,
            categories: ["Closed Body Truck", "Rickshaw", "Small Truck", "Large Truck"],
            freightFields: [
                "Vehicle Category",
                "Loaders Count",
                "Cargo Description",
                "Cargo Photo",
                "Pickup Urgency",
                "Closed Body Required"
            ],
            zones: [
                {
                    id: "zone-default-freight",
                    name: "Default Freight Zone",
                    minDistance: 5,
                    minFare: 1500,
                    extraKmRate: 80,
                    holdCharge: null,
                    nightCharge: null
                }
            ]
        }
    }
];

function normalizeServiceKey(raw) {
    return String(raw || "").trim().toLowerCase();
}

function formatServiceRow(row) {
    if (!row) return null;
    const rawData = row.data && typeof row.data === "object" ? row.data : {};
    const serviceKey = String(rawData.service_key || rawData.id || row.id).trim();
    const serviceType = rawData.service_type || (serviceKey.startsWith("svc-") ? serviceKey.slice(4).replace(/-/g, "_") : null);

    return {
        ...rawData,
        id: serviceKey,
        service_key: serviceKey,
        ...(serviceType ? { service_type: serviceType } : {}),
        uuid: row.id
    };
}

let seededOnce = false;
let seedingPromise = null;

const ServiceModel = {
    DEFAULT_SERVICES,

    async ensureDefaultServices({ force = false } = {}) {
        if (seededOnce && !force) return;
        if (seedingPromise) return seedingPromise;

        seedingPromise = (async () => {
            const client = await db.pool.connect();
            try {
                await client.query("BEGIN");
                await client.query("SELECT pg_advisory_xact_lock(hashtext('dashboard_services_seed'))");

                await client.query(`
                    CREATE TABLE IF NOT EXISTS dashboard_resources (
                        id UUID PRIMARY KEY,
                        resource_type VARCHAR(80) NOT NULL,
                        data JSONB NOT NULL,
                        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
                    )
                `);
                await client.query("CREATE INDEX IF NOT EXISTS idx_dashboard_resources_type ON dashboard_resources(resource_type)");
                await client.query(`
                    CREATE INDEX IF NOT EXISTS idx_dashboard_resources_service_key
                    ON dashboard_resources (LOWER(COALESCE(data->>'service_key', data->>'id', '')))
                    WHERE resource_type = 'services'
                `);

                for (const svc of DEFAULT_SERVICES) {
                    const existing = await client.query(
                        `SELECT id
                         FROM dashboard_resources
                         WHERE resource_type = 'services'
                           AND (
                               id = $1::uuid
                               OR LOWER(COALESCE(data->>'service_key', '')) = LOWER($2)
                               OR LOWER(COALESCE(data->>'id', '')) = LOWER($2)
                               OR LOWER(COALESCE(data->>'service_type', '')) = LOWER($3)
                           )
                         LIMIT 1`,
                        [svc.uuid, svc.data.service_key, svc.data.service_type]
                    );

                    if (!existing.rows[0]) {
                        await client.query(
                            `INSERT INTO dashboard_resources (id, resource_type, data)
                             VALUES ($1::uuid, 'services', $2::jsonb)
                             ON CONFLICT (id) DO NOTHING`,
                            [svc.uuid, JSON.stringify(svc.data)]
                        );
                    }
                }

                await client.query("COMMIT");
                seededOnce = true;
            } catch (err) {
                await client.query("ROLLBACK").catch(() => {});
                throw err;
            } finally {
                client.release();
                seedingPromise = null;
            }
        })();

        return seedingPromise;
    },

    async findRowByIdentifier(identifier, client = db) {
        const clean = normalizeServiceKey(identifier);
        if (!clean) return null;

        const isUuid = isValidUuid(clean);
        const query = isUuid
            ? `SELECT id, data, created_at
               FROM dashboard_resources
               WHERE resource_type = 'services'
                 AND (
                     id = $1::uuid
                     OR LOWER(COALESCE(data->>'service_key', '')) = $2
                     OR LOWER(COALESCE(data->>'id', '')) = $2
                 )
               LIMIT 1`
            : `SELECT id, data, created_at
               FROM dashboard_resources
               WHERE resource_type = 'services'
                 AND (
                     LOWER(COALESCE(data->>'service_key', '')) = $1
                     OR LOWER(COALESCE(data->>'id', '')) = $1
                     OR LOWER(COALESCE(data->>'service_type', '')) = $1
                 )
               LIMIT 1`;

        const params = isUuid ? [normalizeUuid(clean), clean] : [clean];
        const res = await client.query(query, params);
        return res.rows[0] || null;
    },

    async listServices() {
        await this.ensureDefaultServices();
        const res = await db.query(
            `SELECT id, data, created_at
             FROM dashboard_resources
             WHERE resource_type = 'services'
             ORDER BY created_at ASC, id ASC`
        );
        return res.rows.map(formatServiceRow);
    },

    async getService(identifier) {
        await this.ensureDefaultServices();
        const row = await this.findRowByIdentifier(identifier);
        return formatServiceRow(row);
    },

    async createService(payload = {}) {
        await this.ensureDefaultServices();
        const serviceKey = normalizeServiceKey(payload.service_key || payload.id);
        if (!serviceKey) {
            throw createHttpError("service_key or string id (e.g. svc-cab) is required", 400);
        }

        const existing = await this.findRowByIdentifier(serviceKey);
        if (existing) {
            throw createHttpError(`Service "${serviceKey}" already exists`, 409);
        }

        const rowUuid = isValidUuid(payload.uuid) ? normalizeUuid(payload.uuid) : randomUUID();
        const data = {
            ...payload,
            id: serviceKey,
            service_key: serviceKey
        };
        delete data.uuid;

        const res = await db.query(
            `INSERT INTO dashboard_resources (id, resource_type, data)
             VALUES ($1::uuid, 'services', $2::jsonb)
             RETURNING id, data, created_at`,
            [rowUuid, JSON.stringify(data)]
        );
        return formatServiceRow(res.rows[0]);
    },

    async updateService(identifier, payload = {}) {
        await this.ensureDefaultServices();
        const existingRow = await this.findRowByIdentifier(identifier);
        if (!existingRow) return null;

        const existingData = existingRow.data && typeof existingRow.data === "object" ? existingRow.data : {};
        const canonicalKey = String(existingData.service_key || existingData.id || identifier).trim();

        const patch = { ...payload };
        delete patch.uuid;
        patch.id = canonicalKey;
        patch.service_key = canonicalKey;
        if (existingData.service_type && !patch.service_type) {
            patch.service_type = existingData.service_type;
        }

        const res = await db.query(
            `UPDATE dashboard_resources
             SET data = data || $2::jsonb
             WHERE resource_type = 'services' AND id = $1::uuid
             RETURNING id, data, created_at`,
            [existingRow.id, JSON.stringify(patch)]
        );
        return formatServiceRow(res.rows[0]);
    },

    async deleteService(identifier) {
        await this.ensureDefaultServices();
        const existingRow = await this.findRowByIdentifier(identifier);
        if (!existingRow) return false;

        const res = await db.query(
            "DELETE FROM dashboard_resources WHERE resource_type = 'services' AND id = $1::uuid RETURNING id",
            [existingRow.id]
        );
        return Boolean(res.rows[0]);
    },

    _resetSeedFlagForTest() {
        seededOnce = false;
        seedingPromise = null;
    }
};

module.exports = ServiceModel;
