const express = require("express");
const router = express.Router();
const { Pool } = require("pg");
const db = require("../config/db");
const { adminAuthMiddleware } = require("../middleware/role.middleware");
const { success, error } = require("../utils/response");
const { hashPassword, comparePassword, generateReferralCode } = require("../utils/password");

// Wallet / loyalty payment DB mein hai — read/write ke liye auxiliary pool.
if (!process.env.PAYMENT_DATABASE_URL) {
    throw new Error("PAYMENT_DATABASE_URL must be configured in environment variables");
}

const paymentDb = new Pool({
    connectionString: process.env.PAYMENT_DATABASE_URL,
    ...(process.env.PAYMENT_DATABASE_URL.includes("sslmode=require") && { ssl: { rejectUnauthorized: false } }),
    max: 5,
    connectionTimeoutMillis: 2000
});

paymentDb.on("error", (err) => {
    console.error("Unexpected error on idle paymentDb client", err);
});

function mapCustomer(row) {
    return {
        ...row,
        name: row.full_name,
        phone: row.phone_number,
        image: row.avatar_url,
        active: row.status === "active",
        memberSince: row.created_at,
        loginType: "OTP",
        walletBalance: 0,
        loyaltyPoints: 0,
        walletTx: [],
        loyaltyTx: []
    };
}

async function decorateCustomer(row) {
    const customer = mapCustomer(row);
    try {
        const wallet = await paymentDb.query("SELECT current_balance FROM wallets WHERE user_id = $1", [row.id]);
        customer.walletBalance = Number(wallet.rows[0] ? wallet.rows[0].current_balance : 0);
    } catch { /* payment DB unavailable */ }
    try {
        const points = await paymentDb.query(
            "SELECT points_balance FROM customer_loyalty_accounts WHERE customer_user_id = $1",
            [row.id]
        );
        customer.loyaltyPoints = points.rows[0] ? points.rows[0].points_balance : 0;
    } catch { /* payment DB unavailable */ }
    return customer;
}

async function attachWallet(userId) {
    await paymentDb.query(
        `INSERT INTO wallets (user_id, user_type) VALUES ($1, 'passenger')
         ON CONFLICT (user_id) DO NOTHING`,
        [userId]
    );
}

async function creditWallet(userId, amount, description) {
    await attachWallet(userId);
    const wallet = await paymentDb.query("SELECT id, current_balance FROM wallets WHERE user_id = $1", [userId]);
    const balanceBefore = Number(wallet.rows[0].current_balance);
    const balanceAfter = balanceBefore + Number(amount);
    await paymentDb.query("UPDATE wallets SET current_balance = $2, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1", [userId, balanceAfter]);
    await paymentDb.query(
        `INSERT INTO wallet_transactions (wallet_id, amount, txn_type, category, balance_before, balance_after, description, authorized_by_admin_id)
         VALUES ($1, $2, 'credit', 'admin_manual_adjustment', $3, $4, $5, $6)`,
        [wallet.rows[0].id, amount, balanceBefore, balanceAfter, description, null]
    );
    return balanceAfter;
}

// POST /api/v1/admin/auth/change-password (logged-in admin)
router.post("/admin/auth/change-password", adminAuthMiddleware, async (req, res) => {
    try {
        const { currentPassword, nextPassword } = req.body || {};
        if (!nextPassword || nextPassword.length < 8) {
            return error(res, "New password must be at least 8 characters", 400);
        }
        const employee = await db.query("SELECT password_hash FROM admin_employees WHERE id = $1", [req.admin.id]);
        if (!employee.rows[0]) return error(res, "Admin not found", 404);
        const matches = await comparePassword(currentPassword || "", employee.rows[0].password_hash);
        if (!matches) return error(res, "Current password is incorrect", 400);
        const hash = await hashPassword(nextPassword);
        await db.query("UPDATE admin_employees SET password_hash = $2 WHERE id = $1", [req.admin.id, hash]);
        return success(res, "Password updated successfully");
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// PUT /api/v1/admin/auth/profile (logged-in admin profile update)
router.put("/admin/auth/profile", adminAuthMiddleware, async (req, res) => {
    try {
        const { full_name, firstName, lastName, email, phone_number, phone, avatar_url, avatar } = req.body || {};
        const name = full_name || [firstName, lastName].filter(Boolean).join(" ") || null;
        const result = await db.query(
            `UPDATE users SET full_name = COALESCE($2, full_name), email = COALESCE($3, email),
                    phone_number = COALESCE($4, phone_number), avatar_url = COALESCE($5, avatar_url),
                    updated_at = CURRENT_TIMESTAMP
             WHERE id = $1 RETURNING id, full_name, email, phone_number, avatar_url`,
            [req.admin.user_id, name, email || null, phone_number || phone || null, avatar_url || avatar || null]
        );
        if (!result.rows[0]) return error(res, "Admin not found", 404);
        return success(res, "Profile updated", result.rows[0]);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// ---------------- Customers ----------------
router.post("/admin/customers", adminAuthMiddleware, async (req, res) => {
    try {
        const { full_name, name, email, phone_number, phone, gender } = req.body || {};
        const result = await db.query(
            `INSERT INTO users (phone_number, email, full_name, gender, primary_role, status, referral_code, is_phone_verified)
             VALUES ($1, $2, $3, $4, 'passenger', 'active', $5, TRUE) RETURNING *`,
            [phone_number || phone, email || null, full_name || name || null, gender || null, generateReferralCode("PAS")]
        );
        return success(res, "Customer created", await decorateCustomer(result.rows[0]), 201);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.put("/admin/customers/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const { full_name, name, email, gender } = req.body || {};
        const result = await db.query(
            `UPDATE users SET full_name = COALESCE($2, full_name), email = COALESCE($3, email),
                    gender = COALESCE($4, gender), updated_at = CURRENT_TIMESTAMP
             WHERE id = $1 AND primary_role = 'passenger' RETURNING *`,
            [req.params.id, full_name || name, email, gender]
        );
        if (!result.rows[0]) return error(res, "Customer not found", 404);
        return success(res, "Customer updated", await decorateCustomer(result.rows[0]));
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.delete("/admin/customers/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query(
            "DELETE FROM users WHERE id = $1 AND primary_role = 'passenger' RETURNING id",
            [req.params.id]
        );
        if (!result.rows[0]) return error(res, "Customer not found", 404);
        return success(res, "Customer deleted");
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.post("/admin/customers/:id/wallet/topup", adminAuthMiddleware, async (req, res) => {
    try {
        const amount = Number((req.body || {}).amount);
        if (!Number.isFinite(amount) || amount <= 0) return error(res, "Valid amount is required", 400);
        await creditWallet(req.params.id, amount, "Admin wallet top-up");
        const user = await db.query("SELECT * FROM users WHERE id = $1", [req.params.id]);
        return success(res, "Wallet topped up", { customer: await decorateCustomer(user.rows[0]) });
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.post("/admin/customers/:id/points/add", adminAuthMiddleware, async (req, res) => {
    try {
        const points = Math.floor(Number((req.body || {}).points));
        if (!Number.isFinite(points) || points <= 0) return error(res, "Valid points are required", 400);
        await paymentDb.query(
            `INSERT INTO customer_loyalty_accounts (customer_user_id, points_balance, lifetime_points_earned)
             VALUES ($1, $2, $2)
             ON CONFLICT (customer_user_id) DO UPDATE SET
                points_balance = customer_loyalty_accounts.points_balance + EXCLUDED.points_balance,
                lifetime_points_earned = customer_loyalty_accounts.lifetime_points_earned + EXCLUDED.lifetime_points_earned,
                updated_at = CURRENT_TIMESTAMP`,
            [req.params.id, points]
        );
        return success(res, "Loyalty points added", { points });
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.post("/admin/customers/:id/points/convert", adminAuthMiddleware, async (req, res) => {
    try {
        const points = Math.floor(Number((req.body || {}).points));
        if (!Number.isFinite(points) || points <= 0) return error(res, "Valid points are required", 400);
        const account = await paymentDb.query(
            "SELECT points_balance FROM customer_loyalty_accounts WHERE customer_user_id = $1",
            [req.params.id]
        );
        if (!account.rows[0] || account.rows[0].points_balance < points) {
            return error(res, "Not enough loyalty points", 400);
        }
        const rate = await paymentDb.query("SELECT loyalty_conversion_rate FROM platform_financial_settings LIMIT 1");
        const conversionRate = rate.rows[0] ? Number(rate.rows[0].loyalty_conversion_rate) : 0;
        if (!Number.isFinite(conversionRate) || conversionRate <= 0) {
            return error(res, "Loyalty conversion rate is not configured in financial settings", 400);
        }
        const rupees = points / conversionRate;

        await paymentDb.query(
            `UPDATE customer_loyalty_accounts SET points_balance = points_balance - $2,
                    lifetime_points_redeemed = lifetime_points_redeemed + $2, updated_at = CURRENT_TIMESTAMP
             WHERE customer_user_id = $1`,
            [req.params.id, points]
        );
        await creditWallet(req.params.id, rupees, `Loyalty points conversion (${points} pts)`);
        return success(res, "Points converted to wallet balance", { points, rupees });
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.post("/admin/customers/:id/password", adminAuthMiddleware, async (req, res) => {
    // Customer login OTP-based hai, password credential nahi rakhta.
    return success(res, "Customer password is managed via OTP login");
});

router.post("/admin/customers/:id/toggle-active", adminAuthMiddleware, async (req, res) => {
    try {
        const current = await db.query("SELECT status FROM users WHERE id = $1 AND primary_role = 'passenger'", [req.params.id]);
        if (!current.rows[0]) return error(res, "Customer not found", 404);
        const nextStatus = current.rows[0].status === "active" ? "suspended" : "active";
        const updated = await db.query("UPDATE users SET status = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *", [req.params.id, nextStatus]);
        return success(res, `Customer marked as ${nextStatus}`, await decorateCustomer(updated.rows[0]));
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// ---------------- Drivers ----------------
router.post("/admin/drivers", adminAuthMiddleware, async (req, res) => {
    try {
        const { full_name, name, email, phone_number, phone, cnic_number, license_number } = req.body || {};
        const user = await db.query(
            `INSERT INTO users (phone_number, email, full_name, primary_role, status, referral_code, is_phone_verified)
             VALUES ($1, $2, $3, 'driver', 'active', $4, TRUE) RETURNING *`,
            [phone_number || phone, email || null, full_name || name || null, generateReferralCode("DRV")]
        );
        const profile = await db.query(
            `INSERT INTO driver_profiles (user_id, cnic_number, license_number, approval_status)
             VALUES ($1, $2, $3, 'pending') RETURNING *`,
            [user.rows[0].id, cnic_number || null, license_number || null]
        );
        return success(res, "Driver created", profile.rows[0], 201);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.put("/admin/drivers/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const profile = await db.query("SELECT user_id FROM driver_profiles WHERE id = $1", [req.params.id]);
        if (!profile.rows[0]) return error(res, "Driver not found", 404);
        const { full_name, name, email, gender } = req.body || {};
        const updated = await db.query(
            `UPDATE users SET full_name = COALESCE($2, full_name), email = COALESCE($3, email),
                    gender = COALESCE($4, gender), updated_at = CURRENT_TIMESTAMP
             WHERE id = $1 RETURNING *`,
            [profile.rows[0].user_id, full_name || name, email, gender]
        );
        return success(res, "Driver updated", updated.rows[0]);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.delete("/admin/drivers/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query("DELETE FROM driver_profiles WHERE id = $1 RETURNING id", [req.params.id]);
        if (!result.rows[0]) return error(res, "Driver not found", 404);
        return success(res, "Driver deleted");
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.post("/admin/drivers/:id/wallet/topup", adminAuthMiddleware, async (req, res) => {
    try {
        const amount = Number((req.body || {}).amount);
        if (!Number.isFinite(amount) || amount <= 0) return error(res, "Valid amount is required", 400);
        const profile = await db.query("SELECT user_id FROM driver_profiles WHERE id = $1", [req.params.id]);
        if (!profile.rows[0]) return error(res, "Driver not found", 404);
        await paymentDb.query(
            `INSERT INTO wallets (user_id, user_type) VALUES ($1, 'driver') ON CONFLICT (user_id) DO NOTHING`,
            [profile.rows[0].user_id]
        );
        const wallet = await paymentDb.query("SELECT id, current_balance FROM wallets WHERE user_id = $1", [profile.rows[0].user_id]);
        const before = Number(wallet.rows[0].current_balance);
        await paymentDb.query("UPDATE wallets SET current_balance = $2, updated_at = CURRENT_TIMESTAMP WHERE user_id = $1", [profile.rows[0].user_id, before + amount]);
        await paymentDb.query(
            `INSERT INTO wallet_transactions (wallet_id, amount, txn_type, category, balance_before, balance_after, description)
             VALUES ($1, $2, 'credit', 'admin_manual_adjustment', $3, $4, 'Admin driver wallet top-up')`,
            [wallet.rows[0].id, amount, before, before + amount]
        );
        return success(res, "Driver wallet topped up", { balance: before + amount });
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.put("/admin/drivers/:id/vehicle", adminAuthMiddleware, async (req, res) => {
    try {
        const { plate, license_plate, color, model_year } = req.body || {};
        const result = await db.query(
            `UPDATE driver_vehicles SET license_plate = COALESCE($2, license_plate),
                    color = COALESCE($3, color), model_year = COALESCE($4, model_year), updated_at = CURRENT_TIMESTAMP
             WHERE driver_profile_id = $1 AND is_active_vehicle = TRUE RETURNING *`,
            [req.params.id, plate || license_plate, color, model_year]
        );
        return success(res, "Vehicle updated", result.rows[0] || null);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.post("/admin/drivers/:id/toggle-active", adminAuthMiddleware, async (req, res) => {
    try {
        const profile = await db.query("SELECT user_id FROM driver_profiles WHERE id = $1", [req.params.id]);
        if (!profile.rows[0]) return error(res, "Driver not found", 404);
        const current = await db.query("SELECT status FROM users WHERE id = $1", [profile.rows[0].user_id]);
        const nextStatus = current.rows[0].status === "active" ? "suspended" : "active";
        await db.query("UPDATE users SET status = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1", [profile.rows[0].user_id, nextStatus]);
        return success(res, `Driver account marked as ${nextStatus}`);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// ---------------- Roles ----------------
router.post("/admin/roles", adminAuthMiddleware, async (req, res) => {
    try {
        const { name, description, has_full_access } = req.body || {};
        if (!name) return error(res, "Role name is required", 400);
        const result = await db.query(
            "INSERT INTO roles (name, description, has_full_access) VALUES ($1, $2, $3) RETURNING *",
            [name, description || null, Boolean(has_full_access)]
        );
        return success(res, "Role created", result.rows[0], 201);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.put("/admin/roles/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const { name, description, has_full_access } = req.body || {};
        const result = await db.query(
            `UPDATE roles SET name = COALESCE($2, name), description = COALESCE($3, description),
                    has_full_access = COALESCE($4, has_full_access) WHERE id = $1 RETURNING *`,
            [req.params.id, name, description, has_full_access]
        );
        if (!result.rows[0]) return error(res, "Role not found", 404);

        // Roles page poora permission matrix bhejta hai — module-wise upsert karo.
        const permissions = (req.body || {}).permissions;
        if (permissions && typeof permissions === "object") {
            for (const [moduleName, perms] of Object.entries(permissions)) {
                const flag = (key) => Boolean(perms[key] ?? perms[key.toUpperCase()] ?? perms[`can_${key}`]);
                await db.query(
                    `INSERT INTO role_permissions (role_id, module_name, can_view, can_create, can_update, can_delete)
                     VALUES ($1, $2, $3, $4, $5, $6)
                     ON CONFLICT (role_id, module_name) DO UPDATE SET
                        can_view = EXCLUDED.can_view, can_create = EXCLUDED.can_create,
                        can_update = EXCLUDED.can_update, can_delete = EXCLUDED.can_delete`,
                    [req.params.id, moduleName, flag("view"), flag("create"), flag("update"), flag("delete")]
                );
            }
        }

        return success(res, "Role updated", result.rows[0]);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.delete("/admin/roles/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const role = await db.query("SELECT is_protected FROM roles WHERE id = $1", [req.params.id]);
        if (!role.rows[0]) return error(res, "Role not found", 404);
        if (role.rows[0].is_protected) return error(res, "Protected role cannot be deleted", 400);
        await db.query("DELETE FROM roles WHERE id = $1", [req.params.id]);
        return success(res, "Role deleted");
    } catch (err) {
        return error(res, err.message, 500);
    }
});

// ---------------- Employees ----------------
router.get("/admin/employees", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query(
            `SELECT ae.id, ae.user_id, ae.role_id, ae.is_active, ae.last_login_at, ae.created_at,
                    u.full_name, u.email, u.phone_number, r.name AS role_name
             FROM admin_employees ae
             JOIN users u ON ae.user_id = u.id
             JOIN roles r ON ae.role_id = r.id
             ORDER BY ae.created_at DESC`
        );
        return success(res, "Employees retrieved", result.rows);
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.put("/admin/employees/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const { role_id, is_active, full_name, email, phone_number } = req.body || {};
        const employee = await db.query("SELECT user_id FROM admin_employees WHERE id = $1", [req.params.id]);
        if (!employee.rows[0]) return error(res, "Employee not found", 404);

        await db.query(
            `UPDATE admin_employees SET role_id = COALESCE($2, role_id), is_active = COALESCE($3, is_active)
             WHERE id = $1`,
            [req.params.id, role_id || null, typeof is_active === "boolean" ? is_active : null]
        );
        if (full_name || email || phone_number) {
            await db.query(
                `UPDATE users SET full_name = COALESCE($2, full_name), email = COALESCE($3, email),
                        phone_number = COALESCE($4, phone_number), updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1`,
                [employee.rows[0].user_id, full_name || null, email || null, phone_number || null]
            );
        }
        return success(res, "Employee updated");
    } catch (err) {
        return error(res, err.message, 500);
    }
});

router.delete("/admin/employees/:id", adminAuthMiddleware, async (req, res) => {
    try {
        const result = await db.query("DELETE FROM admin_employees WHERE id = $1 RETURNING id", [req.params.id]);
        if (!result.rows[0]) return error(res, "Employee not found", 404);
        return success(res, "Employee deleted");
    } catch (err) {
        return error(res, err.message, 500);
    }
});

module.exports = router;
