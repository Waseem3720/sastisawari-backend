const { Pool } = require("pg");
require("dotenv").config();

function buildPoolConfig() {
    const useSsl = process.env.PGSSLMODE === "require"
        || (process.env.DATABASE_URL && process.env.DATABASE_URL.includes("sslmode=require"));

    if (process.env.DATABASE_URL) {
        return {
            connectionString: process.env.DATABASE_URL,
            ...(useSsl && { ssl: { rejectUnauthorized: false } }),
            max: 20,
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 2000
        };
    }

    const REQUIRED_PG_ENV = ["PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE"];
    const missing = REQUIRED_PG_ENV.filter((key) => !process.env[key]);
    if (missing.length) {
        throw new Error(`Missing DATABASE_URL or required PostgreSQL variables: ${missing.join(", ")}`);
    }

    const pgPort = parseInt(process.env.PGPORT, 10);
    if (!Number.isInteger(pgPort) || pgPort <= 0) {
        throw new Error("PGPORT must be a valid positive integer");
    }

    return {
        host: process.env.PGHOST,
        port: pgPort,
        user: process.env.PGUSER,
        password: process.env.PGPASSWORD,
        database: process.env.PGDATABASE,
        ...(useSsl && { ssl: { rejectUnauthorized: false } }),
        max: 20,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 2000
    };
}

const pool = new Pool(buildPoolConfig());

pool.on("connect", () => {
    const label = process.env.PGDATABASE || "PostgreSQL";
    console.log(`Connected to PostgreSQL (${label})`);
});

pool.on("error", (err) => {
    console.error("Unexpected error on idle PostgreSQL client", err);
});

module.exports = {
    pool,
    query: (text, params) => pool.query(text, params)
};
