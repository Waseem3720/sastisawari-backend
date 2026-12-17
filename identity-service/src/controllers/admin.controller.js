const AdminModel = require("../models/admin.model");
const DriverModel = require("../models/driver.model");
const DocumentModel = require("../models/document.model");
const UserModel = require("../models/user.model");
const AchievementModel = require("../models/achievement.model");
const paymentDb = require("../config/paymentDb");
const { comparePassword, hashPassword } = require("../utils/password");
const { generateAdminToken } = require("../utils/jwt");
const { success, error } = require("../utils/response");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFAULT_SUBSCRIPTION = {
    status: "Inactive",
    planName: "—",
    start: null,
    end: null,
    amount: 0,
    paymentMethod: "—",
    bookingsUsed: 0
};

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALLOWED_GENDERS = ["male", "female", "other"];

function splitFullName(fullName) {
    const parts = String(fullName || "").trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return { firstName: "", lastName: "" };
    if (parts.length === 1) return { firstName: parts[0], lastName: "" };
    return { firstName: parts[0], lastName: parts.slice(1).join(" ") };
}

function formatCustomerSummary(customer, walletBalance = 0, loyaltyPoints = 0) {
    const fullName = customer.name || customer.full_name || "—";
    const { firstName, lastName } = splitFullName(customer.name || customer.full_name || "");
    const rawPhone = customer.phone || customer.phone_number || "";
    const rawEmail = customer.email || "";
    const rawStatus = String(customer.status || "active").toLowerCase();

    return {
        id: customer.id,
        name: fullName,
        full_name: fullName,
        firstName,
        lastName,
        phone: rawPhone || "—",
        rawPhone,
        email: rawEmail || "—",
        rawEmail,
        gender: formatGender(customer.gender),
        rawGender: customer.gender || "",
        image: customer.image || customer.avatar_url || null,
        status: rawStatus,
        active: rawStatus === "active",
        loginType: formatLoginType(customer),
        auth_provider: customer.auth_provider || "phone",
        is_google_linked: Boolean(customer.is_google_linked),
        is_phone_verified: Boolean(customer.is_phone_verified),
        is_email_verified: Boolean(customer.is_email_verified),
        rating: Number(customer.rating ?? customer.rating_avg ?? 0),
        rides: Number(customer.rides ?? customer.total_trips_completed ?? 0),
        referral_code: customer.referral_code || null,
        memberSince: customer.memberSince || customer.created_at,
        createdAt: customer.memberSince || customer.created_at,
        walletBalance: Number(walletBalance || 0),
        loyaltyPoints: Number(loyaltyPoints || 0)
    };
}

async function buildCustomerDetailPayload(customerId) {
    const customer = await UserModel.findCustomerById(customerId);
    if (!customer) return null;

    const [walletDetail, loyaltyDetail] = await Promise.all([
        paymentDb.getUserWalletDetail(customer.id),
        paymentDb.getCustomerLoyaltyDetail(customer.id)
    ]);

    const summary = formatCustomerSummary(customer, walletDetail.balance, loyaltyDetail.pointsBalance);
    const walletSummary = {
        balance: walletDetail.balance,
        inflow: walletDetail.inflow,
        outflow: walletDetail.outflow,
        credit_count: walletDetail.creditCount,
        debit_count: walletDetail.debitCount,
        total_transactions: walletDetail.totalTransactions
    };
    const loyaltySummary = {
        points_balance: loyaltyDetail.pointsBalance,
        earned: loyaltyDetail.earned,
        redeemed: loyaltyDetail.redeemed,
        earned_count: loyaltyDetail.earnedCount,
        redeemed_count: loyaltyDetail.redeemedCount,
        total_transactions: loyaltyDetail.totalTransactions
    };

    return {
        customer: {
            ...summary,
            walletSummary,
            walletTx: walletDetail.transactions,
            loyaltySummary,
            loyaltyTx: loyaltyDetail.transactions,
            loyaltyRules: loyaltyDetail.rules
        },
        wallet_summary: walletSummary,
        wallet_transactions: walletDetail.transactions,
        loyalty_summary: loyaltySummary,
        loyalty_transactions: loyaltyDetail.transactions,
        loyalty_rules: loyaltyDetail.rules
    };
}

function formatGender(gender) {
    const clean = String(gender || "").trim().toLowerCase();
    if (!clean) return "—";
    return clean.charAt(0).toUpperCase() + clean.slice(1);
}

function formatLoginType(driver) {
    const hasPhone = Boolean(driver?.phone_number);
    const hasGoogle = Boolean(driver?.is_google_linked);
    const provider = String(driver?.auth_provider || "").trim().toLowerCase();

    if (hasGoogle && hasPhone) return "Phone + Google";
    if (provider === "google" || hasGoogle) return "Google";
    if (provider === "admin") return "Admin";
    return "OTP";
}

function parseNonNegativeNumber(value, fallback = 0) {
    if (value === undefined || value === null || value === "") return fallback;
    const num = Number(value);
    return Number.isFinite(num) && num >= 0 ? num : NaN;
}

function validateBadgePayload(body, { isEdit = false, existingType = null } = {}) {
    const rawType = String(body.badgeType ?? body.badge_type ?? body.type ?? existingType ?? "").trim().toLowerCase();
    if (!["performance", "achievement"].includes(rawType)) {
        return { errorMessage: "badge_type must be 'performance' or 'achievement'" };
    }

    const name = body.name !== undefined ? String(body.name || "").trim() : undefined;
    const perks = body.perks !== undefined ? String(body.perks || "").trim() : undefined;

    if (!isEdit && (!name || !perks)) {
        return { errorMessage: "Badge name and perks notes are required" };
    }
    if (name !== undefined && (!name || name.length > 120)) {
        return { errorMessage: "Badge name must be 1 to 120 characters" };
    }
    if (perks !== undefined && !perks) {
        return { errorMessage: "Perks notes cannot be empty" };
    }

    const icon = body.icon !== undefined ? String(body.icon || "🏆").trim().slice(0, 20) : undefined;
    const imageUrl = body.image !== undefined
        ? (body.image || null)
        : (body.image_url !== undefined ? (body.image_url || null) : undefined);

    if (rawType === "performance") {
        const ridesTarget = parseNonNegativeNumber(body.rides ?? body.rides_target, isEdit ? undefined : 0);
        const ratingTarget = parseNonNegativeNumber(body.rating ?? body.rating_target, isEdit ? undefined : 0);
        const earningsTarget = parseNonNegativeNumber(body.earnings ?? body.earnings_target, isEdit ? undefined : 0);
        const cancelMax = parseNonNegativeNumber(body.cancelRate ?? body.cancel_rate_max, isEdit ? undefined : 0);
        if ([ridesTarget, ratingTarget, earningsTarget, cancelMax].some((n) => n !== undefined && Number.isNaN(n))) {
            return { errorMessage: "Performance criteria targets must be non-negative numbers" };
        }
        return {
            payload: {
                badge_type: rawType,
                ...(name !== undefined ? { name } : {}),
                ...(icon !== undefined ? { icon } : {}),
                ...(imageUrl !== undefined ? { image_url: imageUrl } : {}),
                ...(perks !== undefined ? { perks } : {}),
                ...(ridesTarget !== undefined ? { rides_target: Math.floor(ridesTarget) } : {}),
                ...(ratingTarget !== undefined ? { rating_target: ratingTarget } : {}),
                ...(earningsTarget !== undefined ? { earnings_target: earningsTarget } : {}),
                ...(cancelMax !== undefined ? { cancel_rate_max: cancelMax } : {}),
                category: null,
                threshold_value: 0
            }
        };
    }

    const category = body.category !== undefined ? String(body.category || "").trim().toLowerCase() : undefined;
    if (!isEdit && !AchievementModel.ALLOWED_CATEGORIES.includes(category)) {
        return { errorMessage: `category must be one of: ${AchievementModel.ALLOWED_CATEGORIES.join(", ")}` };
    }
    if (category !== undefined && !AchievementModel.ALLOWED_CATEGORIES.includes(category)) {
        return { errorMessage: `category must be one of: ${AchievementModel.ALLOWED_CATEGORIES.join(", ")}` };
    }

    const thresholdVal = body.value !== undefined || body.threshold_value !== undefined
        ? Number(body.value ?? body.threshold_value)
        : (isEdit ? undefined : NaN);
    if (thresholdVal !== undefined && (!Number.isFinite(thresholdVal) || thresholdVal <= 0)) {
        return { errorMessage: "Condition value must be greater than 0" };
    }

    return {
        payload: {
            badge_type: rawType,
            ...(name !== undefined ? { name } : {}),
            ...(icon !== undefined ? { icon } : {}),
            ...(imageUrl !== undefined ? { image_url: imageUrl } : {}),
            ...(perks !== undefined ? { perks } : {}),
            ...(category !== undefined ? { category } : {}),
            ...(thresholdVal !== undefined ? { threshold_value: thresholdVal } : {}),
            rides_target: 0,
            rating_target: 0,
            earnings_target: 0,
            cancel_rate_max: 0
        }
    };
}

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

            // Batch lookups: wallet balances & subscriptions (Payment DB) and active vehicles (Identity DB)
            const userIds = drivers.map((driver) => driver.user_id);
            const [walletBalances, subscriptionsByUser, vehiclesByProfile] = await Promise.all([
                paymentDb.getWalletBalancesByUserIds(userIds),
                paymentDb.getDriverSubscriptionsByUserIds(userIds),
                DriverModel.getActiveVehiclesByProfileIds(drivers.map((driver) => driver.id))
            ]);

            const mapped = drivers.map((driver) => {
                const profileVehicle = vehiclesByProfile[String(driver.id).toLowerCase()];
                const sub = subscriptionsByUser[String(driver.user_id)] || DEFAULT_SUBSCRIPTION;
                return {
                    ...driver,
                    name: driver.full_name,
                    phone: driver.phone_number,
                    gender: formatGender(driver.gender),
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
                    loginType: formatLoginType(driver),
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
                    subscription: sub,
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

            const [documents, vehicles, uplines, referralStats, walletDetail, withdrawalDetail, bankDetail, subDetail, incentiveDetail, achievements] = await Promise.all([
                DocumentModel.getDocumentsByProfileId(driver.id),
                DriverModel.getVehicles(driver.id),
                DriverModel.getReferralUplines(driver.user_id),
                DriverModel.getReferralStats(driver.user_id),
                paymentDb.getDriverWalletDetail(driver.user_id),
                paymentDb.getDriverWithdrawalsDetail(driver.user_id),
                paymentDb.getDriverBankDetail(driver.user_id),
                paymentDb.getDriverSubscriptionDetail(driver.user_id),
                paymentDb.getDriverIncentivesDetail(driver.user_id),
                AchievementModel.evaluateAndGetDriverAchievements({
                    driverProfileId: driver.id,
                    ridesCount: Number(driver.total_trips_completed || 0),
                    ratingAvg: Number(driver.rating_avg || 0),
                    totalEarnings: 0,
                    cancelRatePercent: Number(driver.cancellation_rate || 0)
                }).catch(() => ({ systemEnabled: true, badgesEarned: 0, badgesTotal: 0, earnedBadges: [] }))
            ]);

            return success(res, "Driver detail retrieved", {
                driver: {
                    ...driver,
                    gender_formatted: formatGender(driver.gender),
                    active: driver.user_status === "active",
                    login_type: formatLoginType(driver),
                    wallet_balance: walletDetail.balance,
                    bank: bankDetail,
                    subscription: subDetail.current,
                    achievements
                },
                documents,
                vehicles,
                referral_uplines: uplines,
                referral_stats: referralStats,
                wallet_summary: {
                    balance: walletDetail.balance,
                    inflow: walletDetail.inflow,
                    outflow: walletDetail.outflow,
                    credit_count: walletDetail.creditCount,
                    debit_count: walletDetail.debitCount,
                    total_transactions: walletDetail.totalTransactions
                },
                wallet_transactions: walletDetail.transactions,
                withdrawal_summary: {
                    total_amount: withdrawalDetail.totalAmount,
                    approved_amount: withdrawalDetail.approvedAmount,
                    pending_amount: withdrawalDetail.pendingAmount,
                    rejected_amount: withdrawalDetail.rejectedAmount,
                    total_count: withdrawalDetail.totalCount,
                    approved_count: withdrawalDetail.approvedCount,
                    pending_count: withdrawalDetail.pendingCount,
                    rejected_count: withdrawalDetail.rejectedCount
                },
                withdrawals: withdrawalDetail.withdrawals,
                bank: bankDetail,
                incentive_summary: {
                    total_earned: incentiveDetail.totalEarned,
                    qualified_count: incentiveDetail.qualifiedCount,
                    withheld_count: incentiveDetail.withheldCount,
                    total_distributions: incentiveDetail.totalDistributions,
                    by_level: incentiveDetail.byLevel
                },
                incentive_distributions: incentiveDetail.distributions,
                subscription: subDetail.current,
                subscription_history: subDetail.history,
                achievements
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

    // POST /api/v1/admin/drivers/:id/bank/verify
    async verifyDriverBank(req, res) {
        try {
            const driverId = String(req.params.id || "").trim();
            if (!UUID_REGEX.test(driverId)) {
                return error(res, "Valid driver ID UUID is required", 400);
            }
            const { verified } = req.body || {};
            if (typeof verified !== "boolean") {
                return error(res, "verified boolean flag is required", 400);
            }

            const driver = await DriverModel.findById(driverId);
            if (!driver) return error(res, "Driver profile not found", 404);

            const updatedBank = await paymentDb.verifyDriverBankAccount({
                userId: driver.user_id,
                verified,
                adminId: req.admin ? req.admin.id : null
            });
            if (!updatedBank) {
                return error(res, "Driver has not saved a bank account yet", 404);
            }

            return success(
                res,
                verified ? "Driver bank account verified" : "Driver bank account marked as unverified",
                { bank: updatedBank }
            );
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // GET /api/v1/admin/drivers/:id/achievements
    async getDriverAchievements(req, res) {
        try {
            const driverId = String(req.params.id || "").trim();
            if (!UUID_REGEX.test(driverId)) {
                return error(res, "Valid driver ID UUID is required", 400);
            }
            const driver = await DriverModel.findById(driverId);
            if (!driver) return error(res, "Driver profile not found", 404);

            const qRides = req.query?.rides !== undefined ? Number(req.query.rides) : Number(driver.total_trips_completed || 0);
            const qEarnings = req.query?.earnings !== undefined ? Number(req.query.earnings) : 0;
            const qCancel = req.query?.cancel_rate !== undefined ? Number(req.query.cancel_rate) : Number(driver.cancellation_rate || 0);

            const achievements = await AchievementModel.evaluateAndGetDriverAchievements({
                driverProfileId: driver.id,
                ridesCount: Number.isFinite(qRides) && qRides >= 0 ? qRides : 0,
                ratingAvg: Number(driver.rating_avg || 0),
                totalEarnings: Number.isFinite(qEarnings) && qEarnings >= 0 ? qEarnings : 0,
                cancelRatePercent: Number.isFinite(qCancel) && qCancel >= 0 ? qCancel : 0
            });

            return success(res, "Driver achievements retrieved", achievements);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/admin/rewards/badges
    async listBadges(req, res) {
        try {
            const [sys, grouped] = await Promise.all([
                AchievementModel.getSystemSettings(),
                AchievementModel.listBadges()
            ]);
            return success(res, "Achievement badges retrieved", {
                system_enabled: sys.enabled,
                ...grouped
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // PUT /api/v1/admin/rewards/badges/system
    async updateBadgeSystem(req, res) {
        try {
            const { enabled } = req.body || {};
            if (typeof enabled !== "boolean") {
                return error(res, "enabled boolean flag is required", 400);
            }
            const updated = await AchievementModel.setSystemEnabled(enabled);
            return success(res, `Achievement badge system ${updated.enabled ? "enabled" : "disabled"}`, {
                system_enabled: updated.enabled
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/admin/rewards/badges
    async createBadge(req, res) {
        try {
            const { payload, errorMessage } = validateBadgePayload(req.body || {}, { isEdit: false });
            if (errorMessage) return error(res, errorMessage, 400);

            const created = await AchievementModel.createBadge(payload);
            return success(res, "Badge created successfully", created, 201);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // PUT /api/v1/admin/rewards/badges/:id
    async updateBadge(req, res) {
        try {
            const badgeId = String(req.params.id || "").trim();
            if (!UUID_REGEX.test(badgeId)) {
                return error(res, "Valid badge ID UUID is required", 400);
            }

            const existingAll = await AchievementModel.listBadges();
            const existing = [...existingAll.performance, ...existingAll.achievement].find((b) => b.id === badgeId);
            if (!existing) return error(res, "Badge not found", 404);

            const { payload, errorMessage } = validateBadgePayload(req.body || {}, {
                isEdit: true,
                existingType: existing.badgeType
            });
            if (errorMessage) return error(res, errorMessage, 400);

            const updated = await AchievementModel.updateBadge(badgeId, payload);
            return success(res, "Badge updated successfully", updated);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // DELETE /api/v1/admin/rewards/badges/:id
    async deleteBadge(req, res) {
        try {
            const badgeId = String(req.params.id || "").trim();
            if (!UUID_REGEX.test(badgeId)) {
                return error(res, "Valid badge ID UUID is required", 400);
            }

            const deleted = await AchievementModel.deleteBadge(badgeId);
            if (!deleted) return error(res, "Badge not found", 404);
            return success(res, "Badge deleted successfully");
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/admin/customers
    async listCustomers(req, res) {
        try {
            const { limit, offset, search } = req.query;
            const customers = await UserModel.listCustomers({
                limit: Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500),
                offset: Math.max(parseInt(offset, 10) || 0, 0),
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
            const withBalances = customers.map((customer) =>
                formatCustomerSummary(
                    customer,
                    walletBalances[String(customer.id)] ?? 0,
                    loyaltyPoints[String(customer.id)] ?? 0
                )
            );

            return success(res, "Customers retrieved", withBalances);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/admin/customers/:id
    async getCustomerDetail(req, res) {
        try {
            const customerId = String(req.params.id || "").trim();
            if (!UUID_REGEX.test(customerId)) {
                return error(res, "Valid customer ID UUID is required", 400);
            }

            const payload = await buildCustomerDetailPayload(customerId);
            if (!payload) {
                return error(res, "Customer not found", 404);
            }

            return success(res, "Customer detail retrieved", payload);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // PUT /api/v1/admin/customers/:id
    async updateCustomer(req, res) {
        try {
            const customerId = String(req.params.id || "").trim();
            if (!UUID_REGEX.test(customerId)) {
                return error(res, "Valid customer ID UUID is required", 400);
            }

            const existing = await UserModel.findCustomerById(customerId);
            if (!existing) return error(res, "Customer not found", 404);

            const body = req.body || {};
            const composedName = body.full_name ?? body.name ?? (
                (body.firstName !== undefined || body.lastName !== undefined)
                    ? `${String(body.firstName || "").trim()} ${String(body.lastName || "").trim()}`.trim()
                    : undefined
            );
            const fullName = composedName !== undefined ? String(composedName || "").trim() : undefined;
            if (fullName !== undefined && (!fullName || fullName.length > 100)) {
                return error(res, "Full name must be 1 to 100 characters", 400);
            }

            let normalizedEmail;
            let isEmailVerifiedUpdate;
            const incomingEmail = body.email;
            if (incomingEmail !== undefined) {
                const trimmedEmail = String(incomingEmail || "").trim().toLowerCase();
                if (!trimmedEmail) {
                    if (existing.is_google_linked) {
                        return error(res, "Cannot remove email on a Google-linked account", 400);
                    }
                    normalizedEmail = null;
                    isEmailVerifiedUpdate = false;
                } else {
                    if (trimmedEmail.length > 255 || !EMAIL_REGEX.test(trimmedEmail)) {
                        return error(res, "Invalid email address format", 400);
                    }
                    const currentEmail = String(existing.email || "").trim().toLowerCase();
                    if (trimmedEmail !== currentEmail) {
                        if (existing.is_google_linked) {
                            return error(res, "Cannot change email on a Google-linked account", 400);
                        }
                        const owner = await UserModel.findByEmail(trimmedEmail);
                        if (owner && String(owner.id) !== String(customerId)) {
                            return error(res, "Email address is already in use by another account", 409);
                        }
                        isEmailVerifiedUpdate = false;
                    }
                    normalizedEmail = trimmedEmail;
                }
            }

            let normalizedPhone;
            const incomingPhone = body.phone_number !== undefined ? body.phone_number : body.phone;
            if (incomingPhone !== undefined) {
                const trimmedPhone = String(incomingPhone || "").trim();
                if (!trimmedPhone) {
                    if (!existing.is_google_linked && !normalizedEmail && !existing.email) {
                        return error(res, "Phone number is required", 400);
                    }
                    normalizedPhone = null;
                } else {
                    if (trimmedPhone.length > 15) {
                        return error(res, "Phone number cannot exceed 15 characters", 400);
                    }
                    if (trimmedPhone !== String(existing.phone_number || "").trim()) {
                        const phoneOwner = await UserModel.findByPhone(trimmedPhone);
                        if (phoneOwner && String(phoneOwner.id) !== String(customerId)) {
                            return error(res, "Phone number is already registered to another account", 409);
                        }
                    }
                    normalizedPhone = trimmedPhone;
                }
            }

            let normalizedGender;
            if (body.gender !== undefined) {
                const cleanGender = String(body.gender || "").trim().toLowerCase();
                if (!cleanGender) {
                    normalizedGender = null;
                } else if (!ALLOWED_GENDERS.includes(cleanGender)) {
                    return error(res, "Gender must be male, female, or other", 400);
                } else {
                    normalizedGender = cleanGender;
                }
            }

            const incomingAvatar = body.avatar_url !== undefined ? body.avatar_url : body.image;
            const avatarUrl = incomingAvatar !== undefined ? (incomingAvatar || null) : undefined;

            await UserModel.updateCustomerAdmin(customerId, {
                full_name: fullName,
                phone_number: normalizedPhone,
                email: normalizedEmail,
                gender: normalizedGender,
                avatar_url: avatarUrl,
                is_email_verified: isEmailVerifiedUpdate
            });

            const payload = await buildCustomerDetailPayload(customerId);
            return success(res, "Customer updated successfully", payload);
        } catch (err) {
            if (err && err.code === "23505") {
                return error(res, "Email or phone number is already in use", 409);
            }
            return error(res, err.message, 500);
        }
    },

    // DELETE /api/v1/admin/customers/:id
    async deleteCustomer(req, res) {
        try {
            const customerId = String(req.params.id || "").trim();
            if (!UUID_REGEX.test(customerId)) {
                return error(res, "Valid customer ID UUID is required", 400);
            }

            const deleted = await UserModel.deleteCustomer(customerId);
            if (!deleted) return error(res, "Customer not found", 404);
            return success(res, "Customer deleted successfully", { id: deleted.id });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/admin/customers/:id/toggle-active
    async toggleCustomerActive(req, res) {
        try {
            const customerId = String(req.params.id || "").trim();
            if (!UUID_REGEX.test(customerId)) {
                return error(res, "Valid customer ID UUID is required", 400);
            }

            const existing = await UserModel.findCustomerById(customerId);
            if (!existing) return error(res, "Customer not found", 404);

            const nextStatus = existing.status === "active" ? "suspended" : "active";
            await UserModel.updateStatus(customerId, nextStatus);
            const payload = await buildCustomerDetailPayload(customerId);
            return success(res, `Customer ${nextStatus === "active" ? "activated" : "suspended"}`, payload);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/admin/customers/:id/wallet/topup
    async topUpCustomerWallet(req, res) {
        try {
            const customerId = String(req.params.id || "").trim();
            if (!UUID_REGEX.test(customerId)) {
                return error(res, "Valid customer ID UUID is required", 400);
            }

            const existing = await UserModel.findCustomerById(customerId);
            if (!existing) return error(res, "Customer not found", 404);

            const amount = Number(req.body?.amount);
            if (!Number.isFinite(amount) || amount <= 0) {
                return error(res, "Valid positive amount is required", 400);
            }

            await paymentDb.creditUserWalletAdmin({
                userId: customerId,
                amount,
                description: req.body?.description || "Admin customer wallet top-up",
                adminId: req.admin?.id || null
            });

            const payload = await buildCustomerDetailPayload(customerId);
            return success(res, `Rs ${amount} credited to customer wallet`, payload);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // POST /api/v1/admin/customers/:id/points/add
    async addCustomerLoyaltyPoints(req, res) {
        try {
            const customerId = String(req.params.id || "").trim();
            if (!UUID_REGEX.test(customerId)) {
                return error(res, "Valid customer ID UUID is required", 400);
            }

            const existing = await UserModel.findCustomerById(customerId);
            if (!existing) return error(res, "Customer not found", 404);

            const points = Math.floor(Number(req.body?.points));
            if (!Number.isFinite(points) || points <= 0) {
                return error(res, "Valid positive integer points amount is required", 400);
            }

            await paymentDb.addCustomerLoyaltyPointsAdmin({
                userId: customerId,
                points
            });

            const payload = await buildCustomerDetailPayload(customerId);
            return success(res, `${points} loyalty points added`, payload);
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // POST /api/v1/admin/customers/:id/points/convert
    async convertCustomerLoyaltyPoints(req, res) {
        try {
            const customerId = String(req.params.id || "").trim();
            if (!UUID_REGEX.test(customerId)) {
                return error(res, "Valid customer ID UUID is required", 400);
            }

            const existing = await UserModel.findCustomerById(customerId);
            if (!existing) return error(res, "Customer not found", 404);

            const points = Math.floor(Number(req.body?.points));
            if (!Number.isFinite(points) || points <= 0) {
                return error(res, "Valid positive integer points amount is required", 400);
            }

            const conversion = await paymentDb.convertCustomerLoyaltyPointsAdmin({
                userId: customerId,
                points,
                adminId: req.admin?.id || null
            });

            const payload = await buildCustomerDetailPayload(customerId);
            return success(
                res,
                `Converted ${conversion.pointsConverted} points into Rs ${conversion.walletCreditAmount}`,
                {
                    ...payload,
                    conversion
                }
            );
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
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
            const mapped = await Promise.all(roles.map(async (role) => {
                const rows = await AdminModel.getRolePermissions(role.id);
                const permissions = {};
                rows.forEach((row) => {
                    permissions[row.module_name] = {
                        view: Boolean(row.can_view),
                        create: Boolean(row.can_create),
                        update: Boolean(row.can_update),
                        delete: Boolean(row.can_delete)
                    };
                });
                return {
                    ...role,
                    fullAccess: Boolean(role.has_full_access),
                    protected: Boolean(role.is_protected),
                    description: role.description || "No description added",
                    permissions
                };
            }));
            return success(res, "Roles retrieved", mapped);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    async createRole(req, res) {
        try {
            const name = String(req.body?.name || "").trim();
            const description = req.body?.description !== undefined ? String(req.body.description || "").trim() : "No description added";
            if (!name || name.length > 50) {
                return error(res, "Role name must be 1 to 50 characters", 400);
            }

            const existing = await AdminModel.findRoleByName(name);
            if (existing) {
                return error(res, "A role with this name already exists", 409);
            }

            const created = await AdminModel.createRole({ name, description });
            if (req.body?.permissions && typeof req.body.permissions === "object") {
                await AdminModel.updateRoleAndPermissions(created.id, { permissions: req.body.permissions });
            }

            const rows = await AdminModel.getRolePermissions(created.id);
            const permissions = {};
            rows.forEach((row) => {
                permissions[row.module_name] = {
                    view: Boolean(row.can_view),
                    create: Boolean(row.can_create),
                    update: Boolean(row.can_update),
                    delete: Boolean(row.can_delete)
                };
            });

            return success(res, "Role created successfully", {
                ...created,
                fullAccess: Boolean(created.has_full_access),
                protected: Boolean(created.is_protected),
                description: created.description || "No description added",
                permissions
            }, 201);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    async updateRole(req, res) {
        try {
            const roleId = String(req.params.id || "").trim();
            if (!UUID_REGEX.test(roleId)) {
                return error(res, "Valid role ID UUID is required", 400);
            }

            const existing = await AdminModel.findRoleById(roleId);
            if (!existing) return error(res, "Role not found", 404);
            if (existing.has_full_access && req.body?.permissions !== undefined) {
                return error(res, "Full access role permissions cannot be modified", 403);
            }

            const updated = await AdminModel.updateRoleAndPermissions(roleId, {
                name: req.body?.name,
                description: req.body?.description,
                permissions: req.body?.permissions
            });

            const rows = await AdminModel.getRolePermissions(roleId);
            const permissions = {};
            rows.forEach((row) => {
                permissions[row.module_name] = {
                    view: Boolean(row.can_view),
                    create: Boolean(row.can_create),
                    update: Boolean(row.can_update),
                    delete: Boolean(row.can_delete)
                };
            });

            return success(res, "Role updated successfully", {
                ...updated,
                fullAccess: Boolean(updated.has_full_access),
                protected: Boolean(updated.is_protected),
                description: updated.description || "No description added",
                permissions
            });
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
