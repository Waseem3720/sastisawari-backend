/**
 * SastiSawari DB setup.
 * Run (from identity-service folder): node scripts/setup-db.js
 * Reads PG* / DATABASE_URL settings from .env, creates databases, and applies schemas.
 * Initial role/account seeding lives separately in seed/seed.js.
 */
const fs = require("fs");
const path = require("path");
const { Client } = require("pg");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

function getBaseConn() {
    if (process.env.PGHOST && process.env.PGPORT && process.env.PGUSER && process.env.PGPASSWORD) {
        return {
            host: process.env.PGHOST,
            port: parseInt(process.env.PGPORT, 10),
            user: process.env.PGUSER,
            password: process.env.PGPASSWORD,
        };
    }
    if (process.env.DATABASE_URL) {
        const u = new URL(process.env.DATABASE_URL);
        return {
            host: u.hostname,
            port: parseInt(u.port, 10) || 5432,
            user: decodeURIComponent(u.username),
            password: decodeURIComponent(u.password),
        };
    }
    console.error("Missing DATABASE_URL or PGHOST/PGPORT/PGUSER/PGPASSWORD in environment variables");
    process.exit(1);
}

function dbNameFromUrl(urlStr) {
    if (!urlStr) return null;
    return new URL(urlStr).pathname.replace(/^\//, "") || null;
}

const base = getBaseConn();
const identityDbName = process.env.PGDATABASE || dbNameFromUrl(process.env.DATABASE_URL);
const paymentDbName = process.env.PAYMENT_PGDATABASE || dbNameFromUrl(process.env.PAYMENT_DATABASE_URL);
const rideDbName = process.env.RIDE_PGDATABASE || dbNameFromUrl(process.env.RIDE_DATABASE_URL);
const locationDbName = process.env.LOCATION_PGDATABASE || dbNameFromUrl(process.env.LOCATION_DATABASE_URL);

if (!identityDbName || !paymentDbName) {
    console.error("Missing identity or payment database name (PGDATABASE/DATABASE_URL, PAYMENT_DATABASE_URL)");
    process.exit(1);
}

const SERVICES = [
    { name: "identity-service", db: identityDbName },
    ...(rideDbName ? [{ name: "ride-service", db: rideDbName }] : []),
    ...(locationDbName ? [{ name: "location-service", db: locationDbName }] : []),
    { name: "payment-service", db: paymentDbName },
];

const backendRoot = path.join(__dirname, "..", "..");

async function ensureDatabase(dbName) {
    const client = new Client({ ...base, database: "postgres" });
    await client.connect();
    const exists = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
    if (!exists.rows[0]) {
        await client.query(`CREATE DATABASE "${dbName}"`);
        console.log(`created database ${dbName}`);
    } else {
        console.log(`database ${dbName} already exists`);
    }
    await client.end();
}

async function applySchema(service) {
    const schemaPath = path.join(backendRoot, service.name, "database", "schema.sql");
    if (!fs.existsSync(schemaPath)) {
        console.log(`skip schema (not found): ${schemaPath}`);
        return;
    }
    const sql = fs.readFileSync(schemaPath, "utf8");
    const client = new Client({ ...base, database: service.db });
    await client.connect();
    try {
        await client.query(sql);
        console.log(`schema applied: ${service.db}`);
    } finally {
        await client.end();
    }
}

(async () => {
    try {
        for (const service of SERVICES) await ensureDatabase(service.db);
        for (const service of SERVICES) await applySchema(service);
        console.log("DONE: databases and schemas ready.");
        process.exit(0);
    } catch (err) {
        console.error("SETUP FAILED:", err.message);
        process.exit(1);
    }
})();
