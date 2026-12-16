const AdminModel = require("../models/admin.model");
const DriverModel = require("../models/driver.model");
const DocumentModel = require("../models/document.model");
const UserModel = require("../models/user.model");
const paymentDb = require("../config/paymentDb");
const { comparePassword, hashPassword } = require("../utils/password");
const { generateAdminToken } = require("../utils/jwt");
const { success, error } = require("../utils/response");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const AdminController = {
    // POST /api/v1/admin/auth/login
    async login(req, res) {
        try {
            const { email, password } = req.body;

            if (!email || !password) {
                return error(res, "Email and password are required", 400);
            }

            const employee = await AdminModel.findEmployeeByEmail(email.toLowerCase().trim());
            if (!employee) {
                return error(res, "Invalid email or password", 401);
            }

            const isMatch = await comparePassword(password, employee.password_hash);
            if (!isMatch) {
                return error(res, "Invalid email or password", 401);
            }

            // Fetch permissions for this employee's role
            const permissions = await AdminModel.getRolePermissions(employee.role_id);

            await AdminModel.updateLastLogin(employee.id);

            const token = generateAdminToken({
                id: employee.id,
                user_id: employee.user_id,
                role_id: employee.role_id,
                role_name: employee.role_name,
                has_full_access: employee.has_full_access
            });

            return success(res, "Admin logged in successfully", {
                token,
                employee: {
                    id: employee.id,
                    full_name: employee.full_name,
                    email: employee.email,
                    role: employee.role_name,
                    has_full_access: employee.has_full_access
                },
                permissions
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/admin/drivers?status={pending|approved|rejected|all}
    async listDrivers(req, res) {
        try {
            const { status, limit, offset, search } = req.query;
            const drivers = await DriverModel.listDrivers({
                status: status || null,
                limit: parseInt(limit, 10) || 20,
                offset: parseInt(offset, 10) || 0,
                search: search || ""
            });

            // Batch lookups: wallet balances (Payment DB) and active vehicles (Identity DB)
            const [walletBalances, vehiclesByProfile] = await Promise.all([
                paymentDb.getWalletBalancesByUserIds(drivers.map((driver) => driver.user_id)),
                DriverModel.getActiveVehiclesByProfileIds(drivers.map((driver) => driver.id))
            ]);

            const mapped = drivers.map((driver) => {
                const profileVehicle = vehiclesByProfile[String(driver.id).toLowerCase()];
                return {
                    ...driver,
                    name: driver.full_name,
                    phone: driver.phone_number,
                    image: driver.avatar_url,
                    online: Boolean(driver.is_online),
                    verified: Boolean(driver.is_driver_verified),
                    active: driver.user_status === "active",
                    status: driver.approval_status
                        ? String(driver.approval_status).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
                        : driver.approval_status,
                    rating: Number(driver.rating_avg || 0),
                    rides: driver.total_trips_completed || 0,
                    earnings: 0,
                    walletBalance: walletBalances[String(driver.user_id)] ?? 0,
                    memberSince: driver.created_at,
                    loginType: "OTP",
                    vehicle: profileVehicle
                        ? {
                            plate: profileVehicle.plate,
                            brand: profileVehicle.brand,
                            model: profileVehicle.model,
                            type: profileVehicle.type,
                            typeCode: profileVehicle.type_code,
                            title: profileVehicle.title,
                            capacity: profileVehicle.capacity
                        }
                        : { plate: "", brand: "", model: "", type: "", title: "", capacity: "" },
                    subscription: { status: "Inactive", planName: "\u2014" },
                    documents: [],
                    walletTx: [],
                    withdrawals: [],
                    ridesByType: {}
                };
            });

            return success(res, "Drivers retrieved", mapped);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/admin/drivers/:id (Full 10-tab driver drill-down)
    async getDriverDetail(req, res) {
        try {
            const driverId = String(req.params.id || "").trim();
            if (!UUID_REGEX.test(driverId)) {
                return error(res, "Valid driver ID UUID is required", 400);
            }

            const driver = await DriverModel.findById(driverId);

            if (!driver) {
                return error(res, "Driver profile not found", 404);
            }

            const documents = await DocumentModel.getDocumentsByProfileId(driver.id);
            const vehicles = await DriverModel.getVehicles(driver.id);
            const uplines = await DriverModel.getReferralUplines(driver.user_id);

            return success(res, "Driver detail retrieved", {
                driver,
                documents,
                vehicles,
                referral_uplines: uplines
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/admin/drivers/:id/verify
    async verifyDriver(req, res) {
        try {
            const driverId = req.params.id;
            const { status, rejection_reason } = req.body;

            if (!["approved", "rejected", "pending"].includes(status)) {
                return error(res, "Invalid status. Must be 'approved', 'rejected', or 'pending'.", 400);
            }

            if (status === "rejected" && !rejection_reason) {
                return error(res, "Rejection reason is required when rejecting a driver", 400);
            }

            const updated = await DriverModel.updateApprovalStatus(driverId, {
                status,
                rejection_reason: rejection_reason || null,
                adminId: req.admin ? req.admin.id : null
            });

            return success(res, `Driver status updated to ${status}`, updated);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/admin/drivers/:id/documents/:docId/verify
    async verifyDriverDocument(req, res) {
        try {
            const driverId = String(req.params.id || "").trim();
            const docId = String(req.params.docId || "").trim();
            if (!UUID_REGEX.test(driverId) || !UUID_REGEX.test(docId)) {
                return error(res, "Valid driver ID and document ID UUIDs are required", 400);
            }

            const { status, rejection_reason } = req.body || {};
            if (!["approved", "rejected", "pending"].includes(status)) {
                return error(res, "Invalid status. Must be 'approved', 'rejected', or 'pending'.", 400);
            }

            const trimmedReason = rejection_reason ? String(rejection_reason).trim() : "";
            if (status === "rejected" && !trimmedReason) {
                return error(res, "Rejection reason is required when rejecting a document", 400);
            }

            const updated = await DocumentModel.updateDocumentStatus(docId, {
                driverProfileId: driverId,
                status,
                rejection_reason: status === "rejected" ? trimmedReason : null,
                adminId: req.admin ? req.admin.id : null
            });
            if (!updated) {
                return error(res, "Driver document not found", 404);
            }

            return success(res, `Document status updated to ${status}`, updated);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/admin/drivers/:id/toggle-status (Suspend / Activate)
    async toggleDriverStatus(req, res) {
        try {
            const driverId = req.params.id;
            const { status } = req.body; // 'active' or 'suspended'

            if (!["active", "suspended"].includes(status)) {
                return error(res, "Status must be 'active' or 'suspended'", 400);
            }

            const driver = await DriverModel.findById(driverId);
            if (!driver) return error(res, "Driver not found", 404);

            await UserModel.updateStatus(driver.user_id, status);

            // If suspended, flip online status to false
            if (status === "suspended") {
                await DriverModel.toggleOnline(driver.user_id, false).catch(() => { });
            }

            return success(res, `Driver account marked as ${status}`);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/admin/customers
    async listCustomers(req, res) {
        try {
            const { limit, offset, search } = req.query;
            const customers = await UserModel.listCustomers({
                limit: parseInt(limit, 10) || 20,
                offset: parseInt(offset, 10) || 0,
                search: search || ""
            });

            // One batch lookup: wallet balances live in the Payment DB, keyed by user id.
            const walletBalances = await paymentDb.getWalletBalancesByUserIds(
                customers.map((customer) => customer.id)
            );
            // One batch lookup: loyalty points live in the Payment DB too.
            const loyaltyPoints = await paymentDb.getLoyaltyPointsByUserIds(
                customers.map((customer) => customer.id)
            );
            const withBalances = customers.map((customer) => ({
                ...customer,
                walletBalance: walletBalances[String(customer.id)] ?? 0,
                loyaltyPoints: loyaltyPoints[String(customer.id)] ?? 0
            }));

            return success(res, "Customers retrieved", withBalances);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/admin/referrals/tree/:driverUserId
    async getReferralHierarchy(req, res) {
        try {
            const driverUserId = req.params.driverUserId;
            const uplines = await DriverModel.getReferralUplines(driverUserId, 20);

            return success(res, "Referral upline tree retrieved (up to 20 levels)", uplines);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // Roles and Permissions Management
    async getRoles(req, res) {
        try {
            const roles = await AdminModel.getRoles();
            // Har role ke saath module-wise permissions bhi bhejo (Roles matrix ke liye).
            const mapped = await Promise.all(roles.map(async (role) => {
                const rows = await AdminModel.getRolePermissions(role.id);
                const permissions = {};
                rows.forEach((row) => {
                    permissions[row.module_name] = {
                        view: row.can_view,
                        create: row.can_create,
                        update: row.can_update,
                        delete: row.can_delete
                    };
                });
                return { ...role, permissions };
            }));
            return success(res, "Roles retrieved", mapped);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    async updateRolePermissions(req, res) {
        try {
            const roleId = req.params.id;
            const { module_name, can_view, can_create, can_update, can_delete } = req.body;

            if (!module_name) {
                return error(res, "module_name is required", 400);
            }

            const perm = await AdminModel.updatePermission(roleId, module_name, {
                can_view: Boolean(can_view),
                can_create: Boolean(can_create),
                can_update: Boolean(can_update),
                can_delete: Boolean(can_delete)
            });

            return success(res, "Permission updated", perm);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // Create Admin Employee
    async createEmployee(req, res) {
        try {
            const { full_name, email, phone_number, role_id, password } = req.body;

            if (!email || !password || !role_id) {
                return error(res, "Email, password, and role_id are required", 400);
            }

            // Check if user already exists
            let user = await UserModel.findByEmail(email);
            if (!user) {
                const { generateReferralCode } = require("../utils/password");
                user = await UserModel.createUser({
                    phone_number: phone_number || null,
                    full_name,
                    email: email.toLowerCase(),
                    auth_provider: "admin",
                    is_phone_verified: Boolean(phone_number),
                    referral_code: generateReferralCode("ADM"),
                    primary_role: "admin"
                });
            }

            const password_hash = await hashPassword(password);
            const employee = await AdminModel.createEmployee({
                user_id: user.id,
                role_id,
                password_hash
            });

            return success(res, "Admin employee created successfully", employee, 201);
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = AdminController;
