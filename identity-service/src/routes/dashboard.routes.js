const express = require("express");
const router = express.Router();
const db = require("../config/db");
const { adminAuthMiddleware } = require("../middleware/role.middleware");
const { success, error } = require("../utils/response");
const { randomUUID } = require("crypto");
const nodemailer = require("nodemailer");

/**
 * Admin Dashboard ke woh resources jo identity-service ke paas hain.
 * Documents, Rewards, Incentive Levels aur Dispatch Users generic JSONB store
 * mein rakhe jate hain; Vehicles master catalog real tables se aata hai.
 */
const GENERIC_TYPES = ["documents", "rewards/categories", "incentives/levels", "dispatch/users"];

// Tables ek dafa ensure kar lo (schema.sql ke baghair bhi chalta rahe).
(async () => {
    try {
        await db.query(`CREATE TABLE IF NOT EXISTS dashboard_resources (
            id UUID PRIMARY KEY,
            resource_type VARCHAR(80) NOT NULL,
            data JSONB NOT NULL,
            created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
        )`);
        await db.query(`CREATE INDEX IF NOT EXISTS idx_dashboard_resources_type ON dashboard_resources(resource_type)`);
        await db.query(`CREATE TABLE IF NOT EXISTS dashboard_settings (
            key VARCHAR(120) PRIMARY KEY,
            value JSONB NOT NULL,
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

// Generic CRUD — har dashboard resource ke liye same behaviour.
GENERIC_TYPES.forEach((type) => {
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
            const removed = await deleteResource(type, req.params.id);
            if (!removed) return error(res, "Record not found", 404);
            return success(res, "Record deleted");
        } catch (err) {
            return error(res, err.message, 500);
        }
    });
});

// Incentive hierarchy — referral upline tree (identity DB).
router.get("/admin/incentives/hierarchy", adminAuthMiddleware, async (req, res) => {
    try {
        const { userId } = req.query;
        if (!userId) return success(res, "Hierarchy seed retrieved", []);
        const tree = await db.query(
            `SELECT drt.depth, drt.ancestor_driver_id AS user_id, u.full_name, u.phone_number, u.referral_code
             FROM driver_referral_tree drt
             JOIN users u ON drt.ancestor_driver_id = u.id
             WHERE drt.descendant_driver_id = $1 AND drt.depth <= 20
             ORDER BY drt.depth ASC`,
            [userId]
        );
        return success(res, "Hierarchy tree retrieved", tree.rows);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// Generic settings store: GET/PUT /admin/settings/:key
router.get("/admin/settings/:key", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query("SELECT value FROM dashboard_settings WHERE key = $1", [req.params.key]);
        return success(res, "Settings retrieved", result.rows[0] ? result.rows[0].value : {});
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.put("/admin/settings/:key", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query(
            `INSERT INTO dashboard_settings (key, value, updated_at)
             VALUES ($1, $2, CURRENT_TIMESTAMP)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP
             RETURNING value`,
            [req.params.key, req.body || {}]
        );
        return success(res, "Settings saved", result.rows[0].value);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// SMTP test — dashboard ke diye gaye credentials se asli test email bhejta hai.
router.post("/admin/settings/smtp/test", adminAuthMiddleware, async (req, res) => {
    const { host, port, userName, password, encryption, recipient } = req.body || {};
    if (!recipient) return error(res, "Recipient email is required", 400);
    if (!host || !port || !userName || !password) {
        return error(res, "SMTP host, port, user name and password are required", 400);
    }

    const secure = String(encryption || "").toUpperCase() === "SSL" || Number(port) === 465;
    const transporter = nodemailer.createTransport({
        host,
        port: Number(port),
        secure,
        auth: { user: userName, pass: password },
        connectionTimeout: 10000
    });

    try {
        await transporter.verify();
        await transporter.sendMail({
            from: userName,
            to: recipient,
            subject: "Sasti Sawari — SMTP test email",
            text: "Ye test email Sasti Sawari admin dashboard ke SMTP settings se bheji gayi hai."
        });
        return success(res, `Test email sent to ${recipient}`);
    } catch (err) {
        return error(res, `SMTP test failed: ${err.message}`, 502);
    } finally {
        transporter.close();
    }
});

// Vehicle master catalog CRUD (real tables).
function vehicleTable(kind) {
    if (kind === "types") return "vehicle_types";
    if (kind === "brands") return "vehicle_brands";
    if (kind === "models") return "vehicle_models";
    return null;
}

["types", "brands", "models"].forEach((kind) => {
    const table = vehicleTable(kind);

    router.get(`/admin/vehicles/${kind}`, adminAuthMiddleware, async (req, res) => {
        try {
            const result = await db.query(`SELECT * FROM ${table} ORDER BY created_at ASC`);
            return success(res, "Records retrieved", result.rows);
        } catch (err) {
            return error(res, err.message, 500);
        }
    });

    router.post(`/admin/vehicles/${kind}`, adminAuthMiddleware, async (req, res) => {
        try {
            const payload = req.body || {};
            const keys = Object.keys(payload).filter((key) => key !== "id" && key !== "created_at");
            if (!keys.length) return error(res, "No fields provided", 400);
            const columns = keys.join(", ");
            const placeholders = keys.map((_, index) => `$${index + 1}`).join(", ");
            const values = keys.map((key) => payload[key]);
            const result = await db.query(
                `INSERT INTO ${table} (${columns}) VALUES (${placeholders}) RETURNING *`,
                values
            );
            return success(res, "Record created", result.rows[0], 201);
        } catch (err) {
            return error(res, err.message, 500);
        }
    });

    router.put(`/admin/vehicles/${kind}/:id`, adminAuthMiddleware, async (req, res) => {
        try {
            const payload = req.body || {};
            const keys = Object.keys(payload).filter((key) => key !== "id" && key !== "created_at");
            if (!keys.length) return error(res, "No fields provided", 400);
            const sets = keys.map((key, index) => `${key} = $${index + 1}`).join(", ");
            const values = keys.map((key) => payload[key]);
            values.push(req.params.id);
            const result = await db.query(
                `UPDATE ${table} SET ${sets} WHERE id = $${values.length} RETURNING *`,
                values
            );
            if (!result.rows[0]) return error(res, "Record not found", 404);
            return success(res, "Record updated", result.rows[0]);
        } catch (err) {
            return error(res, err.message, 500);
        }
    });

    router.delete(`/admin/vehicles/${kind}/:id`, adminAuthMiddleware, async (req, res) => {
        try {
            const result = await db.query(`DELETE FROM ${table} WHERE id = $1 RETURNING id`, [req.params.id]);
            if (!result.rows[0]) return error(res, "Record not found", 404);
            return success(res, "Record deleted");
        } catch (err) {
            return error(res, err.message, 500);
        }
    });
});

module.exports = router;
