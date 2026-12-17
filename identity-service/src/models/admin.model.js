const db = require("../config/db");

const AdminModel = {
    async findEmployeeByEmail(email) {
        const res = await db.query(
            `SELECT ae.*, u.full_name, u.email, u.phone_number, r.name as role_name, r.has_full_access
             FROM admin_employees ae
             JOIN users u ON ae.user_id = u.id
             JOIN roles r ON ae.role_id = r.id
             WHERE u.email = $1 AND ae.is_active = TRUE`,
            [email]
        );
        return res.rows[0] || null;
    },

    async findEmployeeById(id) {
        const res = await db.query(
            `SELECT ae.*, u.full_name, u.email, u.phone_number, r.name as role_name, r.has_full_access
             FROM admin_employees ae
             JOIN users u ON ae.user_id = u.id
             JOIN roles r ON ae.role_id = r.id
             WHERE ae.id = $1`,
            [id]
        );
        return res.rows[0] || null;
    },

    async createEmployee({ user_id, role_id, password_hash }) {
        const res = await db.query(
            `INSERT INTO admin_employees (user_id, role_id, password_hash)
             VALUES ($1, $2, $3)
             RETURNING *`,
            [user_id, role_id, password_hash]
        );
        return res.rows[0];
    },

    async updateLastLogin(id) {
        await db.query(
            "UPDATE admin_employees SET last_login_at = CURRENT_TIMESTAMP WHERE id = $1",
            [id]
        );
    },

    async getRoles() {
        const res = await db.query(
            "SELECT * FROM roles ORDER BY created_at ASC"
        );
        return res.rows;
    },

    async findRoleById(roleId) {
        const res = await db.query(
            "SELECT * FROM roles WHERE id = $1 LIMIT 1",
            [roleId]
        );
        return res.rows[0] || null;
    },

    async findRoleByName(name) {
        const res = await db.query(
            "SELECT * FROM roles WHERE LOWER(name) = LOWER($1) LIMIT 1",
            [String(name || "").trim()]
        );
        return res.rows[0] || null;
    },

    async createRole({ name, description = "No description added" }) {
        const res = await db.query(
            `INSERT INTO roles (name, description, is_protected, has_full_access)
             VALUES ($1, $2, FALSE, FALSE)
             RETURNING *`,
            [String(name).trim(), String(description || "No description added").trim()]
        );
        return res.rows[0];
    },

    async getRolePermissions(roleId) {
        const res = await db.query(
            "SELECT * FROM role_permissions WHERE role_id = $1 ORDER BY module_name ASC",
            [roleId]
        );
        return res.rows;
    },

    async updateRoleAndPermissions(roleId, { name, description, permissions }) {
        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            const existingRes = await client.query("SELECT * FROM roles WHERE id = $1 FOR UPDATE", [roleId]);
            const existing = existingRes.rows[0];
            if (!existing) {
                await client.query("ROLLBACK");
                return null;
            }

            if ((name !== undefined && !existing.is_protected) || description !== undefined) {
                const nextName = !existing.is_protected && name !== undefined ? String(name).trim() : existing.name;
                const nextDesc = description !== undefined ? String(description || "").trim() : existing.description;
                await client.query(
                    "UPDATE roles SET name = $2, description = $3 WHERE id = $1",
                    [roleId, nextName, nextDesc]
                );
            }

            if (permissions && typeof permissions === "object" && !existing.has_full_access) {
                for (const [moduleName, entry] of Object.entries(permissions)) {
                    const cleanModule = String(moduleName || "").trim().slice(0, 50);
                    if (!cleanModule || !entry || typeof entry !== "object") continue;
                    await client.query(
                        `INSERT INTO role_permissions (role_id, module_name, can_view, can_create, can_update, can_delete)
                         VALUES ($1, $2, $3, $4, $5, $6)
                         ON CONFLICT (role_id, module_name) DO UPDATE SET
                            can_view = EXCLUDED.can_view,
                            can_create = EXCLUDED.can_create,
                            can_update = EXCLUDED.can_update,
                            can_delete = EXCLUDED.can_delete`,
                        [
                            roleId,
                            cleanModule,
                            Boolean(entry.view ?? entry.can_view),
                            Boolean(entry.create ?? entry.can_create),
                            Boolean(entry.update ?? entry.can_update),
                            Boolean(entry.delete ?? entry.can_delete)
                        ]
                    );
                }
            }

            await client.query("COMMIT");
            return await this.findRoleById(roleId);
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    },

    async updatePermission(roleId, moduleName, { can_view, can_create, can_update, can_delete }) {
        const res = await db.query(
            `INSERT INTO role_permissions (role_id, module_name, can_view, can_create, can_update, can_delete)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (role_id, module_name) DO UPDATE SET
                can_view = EXCLUDED.can_view,
                can_create = EXCLUDED.can_create,
                can_update = EXCLUDED.can_update,
                can_delete = EXCLUDED.can_delete
             RETURNING *`,
            [roleId, moduleName, can_view, can_create, can_update, can_delete]
        );
        return res.rows[0];
    }
};

module.exports = AdminModel;
