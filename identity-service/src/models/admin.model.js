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

    async getRolePermissions(roleId) {
        const res = await db.query(
            "SELECT * FROM role_permissions WHERE role_id = $1 ORDER BY module_name ASC",
            [roleId]
        );
        return res.rows;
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
