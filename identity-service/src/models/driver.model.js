const db = require("../config/db");

const DRIVER_RIDE_SETTINGS_KEY = "sasti-sawari-driver-ride-settings";

async function getOnboardingRules() {
    try {
        const res = await db.query(
            "SELECT value FROM dashboard_settings WHERE key = $1 LIMIT 1",
            [DRIVER_RIDE_SETTINGS_KEY]
        );
        const val = res.rows[0]?.value || {};
        return {
            requireDocumentVerification: val.documentVerification !== "No",
            autoApprove: val.autoApprove === "Yes"
        };
    } catch {
        return { requireDocumentVerification: true, autoApprove: false };
    }
}

const DriverModel = {
    async evaluateAutoApproval(userId) {
        const { requireDocumentVerification, autoApprove } = await getOnboardingRules();
        if (!autoApprove) return null;

        const profile = await this.findByUserId(userId);
        if (!profile) return null;

        if (requireDocumentVerification) {
            const docsRes = await db.query(
                "SELECT document_type FROM driver_documents WHERE driver_profile_id = $1",
                [profile.id]
            );
            const docTypes = new Set(docsRes.rows.map((r) => r.document_type));
            const vehRes = await db.query(
                "SELECT id FROM driver_vehicles WHERE driver_profile_id = $1 AND is_active_vehicle = TRUE LIMIT 1",
                [profile.id]
            );
            const complete = Boolean(profile.cnic_number && profile.license_number)
                && docTypes.has("license_front")
                && docTypes.has("cnic_front")
                && Boolean(vehRes.rows[0]);
            if (!complete) return null;

            await db.query(
                `UPDATE driver_documents
                 SET status = 'approved', verified_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
                 WHERE driver_profile_id = $1 AND status = 'pending'`,
                [profile.id]
            );
        }

        return this.updateApprovalStatus(profile.id, { status: "approved" });
    },
    async findByUserId(userId) {
        const res = await db.query(
            "SELECT * FROM driver_profiles WHERE user_id = $1",
            [userId]
        );
        return res.rows[0] || null;
    },

    async findById(id) {
        const res = await db.query(
            `SELECT dp.*, u.phone_number, u.email, u.full_name, u.avatar_url, u.rating_avg, u.total_trips_completed, u.is_driver_verified
             FROM driver_profiles dp
             JOIN users u ON dp.user_id = u.id
             WHERE dp.id = $1`,
            [id]
        );
        return res.rows[0] || null;
    },

    async createOrUpdateProfile(userId, { cnic_number, license_number, license_expiry_date }) {
        const existing = await this.findByUserId(userId);
        if (existing) {
            const res = await db.query(
                `UPDATE driver_profiles
                 SET cnic_number = COALESCE($2, cnic_number),
                     license_number = COALESCE($3, license_number),
                     license_expiry_date = COALESCE($4, license_expiry_date),
                     approval_status = 'pending',
                     updated_at = CURRENT_TIMESTAMP
                 WHERE user_id = $1
                 RETURNING *`,
                [userId, cnic_number, license_number, license_expiry_date]
            );
            return res.rows[0];
        } else {
            const res = await db.query(
                `INSERT INTO driver_profiles (
                    user_id, cnic_number, license_number, license_expiry_date, approval_status
                ) VALUES ($1, $2, $3, $4, 'pending')
                RETURNING *`,
                [userId, cnic_number, license_number, license_expiry_date]
            );
            return res.rows[0];
        }
    },

    async toggleOnline(userId, isOnline) {
        // Enforce verification gate: Driver MUST be verified (Driver.md DREG-3)
        const userRes = await db.query("SELECT is_driver_verified FROM users WHERE id = $1", [userId]);
        if (!userRes.rows[0] || !userRes.rows[0].is_driver_verified) {
            throw new Error("Cannot go online. Your profile is not approved yet.");
        }

        const res = await db.query(
            `UPDATE driver_profiles 
             SET is_online = $2, updated_at = CURRENT_TIMESTAMP 
             WHERE user_id = $1 
             RETURNING *`,
            [userId, isOnline]
        );
        return res.rows[0];
    },

    async updateApprovalStatus(driverProfileId, { status, rejection_reason = null, adminId = null }) {
        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            const res = await client.query(
                `UPDATE driver_profiles
                 SET approval_status = $2,
                     rejection_reason = $3,
                     reviewed_by_admin_id = $4,
                     reviewed_at = CURRENT_TIMESTAMP,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                 RETURNING *`,
                [driverProfileId, status, rejection_reason, adminId]
            );

            const driverProfile = res.rows[0];
            if (!driverProfile) throw new Error("Driver profile not found");

            // If approved, flip is_driver_verified on users table
            const isVerified = (status === "approved");
            await client.query(
                `UPDATE users 
                 SET is_driver_verified = $2, 
                     primary_role = CASE WHEN $2 = TRUE THEN 'driver' ELSE primary_role END,
                     updated_at = CURRENT_TIMESTAMP 
                 WHERE id = $1`,
                [driverProfile.user_id, isVerified]
            );

            await client.query("COMMIT");
            return driverProfile;
        } catch (err) {
            await client.query("ROLLBACK");
            throw err;
        } finally {
            client.release();
        }
    },

    async listDrivers({ status = null, limit = 20, offset = 0, search = "" }) {
        let query = `
            SELECT dp.*, u.phone_number, u.email, u.full_name, u.avatar_url, u.rating_avg, u.total_trips_completed, u.is_driver_verified, u.status as user_status
            FROM driver_profiles dp
            JOIN users u ON dp.user_id = u.id
            WHERE 1=1
        `;
        const params = [];

        if (status && status !== "all") {
            params.push(status);
            query += ` AND dp.approval_status = $${params.length}`;
        }

        if (search) {
            params.push(`%${search}%`);
            query += ` AND (u.full_name ILIKE $${params.length} OR u.phone_number ILIKE $${params.length} OR dp.cnic_number ILIKE $${params.length})`;
        }

        query += ` ORDER BY dp.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
        params.push(limit, offset);

        const res = await db.query(query, params);
        return res.rows;
    },

    // Vehicle Association
    async saveVehicle(driverProfileId, { vehicle_type_id, brand_id, model_id, license_plate, color, model_year }) {
        // Set previous active vehicle to false
        await db.query(
            "UPDATE driver_vehicles SET is_active_vehicle = FALSE WHERE driver_profile_id = $1",
            [driverProfileId]
        );

        const res = await db.query(
            `INSERT INTO driver_vehicles (
                driver_profile_id, vehicle_type_id, brand_id, model_id, license_plate, color, model_year, is_active_vehicle
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE)
            RETURNING *`,
            [driverProfileId, vehicle_type_id, brand_id, model_id, license_plate, color, model_year]
        );
        return res.rows[0];
    },

    async getVehicles(driverProfileId) {
        const res = await db.query(
            `SELECT dv.*, vt.title as vehicle_type_title, vt.code as vehicle_type_code, vb.name as brand_name, vm.name as model_name
             FROM driver_vehicles dv
             LEFT JOIN vehicle_types vt ON dv.vehicle_type_id = vt.id
             LEFT JOIN vehicle_brands vb ON dv.brand_id = vb.id
             LEFT JOIN vehicle_models vm ON dv.model_id = vm.id
             WHERE dv.driver_profile_id = $1
             ORDER BY dv.is_active_vehicle DESC, dv.created_at DESC`,
            [driverProfileId]
        );
        return res.rows;
    },

    // Referral Tree (Closure Table for 20-level MLM hierarchy)
    async addReferralClosure(referrerUserId, newDriverUserId) {
        // 1. Direct upline (depth = 1)
        await db.query(
            `INSERT INTO driver_referral_tree (ancestor_driver_id, descendant_driver_id, depth)
             VALUES ($1, $2, 1)
             ON CONFLICT DO NOTHING`,
            [referrerUserId, newDriverUserId]
        );

        // 2. Transitive uplines (copy referrer's uplines with depth + 1 up to depth <= 20)
        await db.query(
            `INSERT INTO driver_referral_tree (ancestor_driver_id, descendant_driver_id, depth)
             SELECT ancestor_driver_id, $2, depth + 1
             FROM driver_referral_tree
             WHERE descendant_driver_id = $1 AND depth < 20
             ON CONFLICT DO NOTHING`,
            [referrerUserId, newDriverUserId]
        );
    },

    async getReferralUplines(driverUserId, maxDepth = 20) {
        const res = await db.query(
            `SELECT drt.ancestor_driver_id, drt.depth, u.full_name, u.phone_number, u.email, u.rating_avg
             FROM driver_referral_tree drt
             JOIN users u ON drt.ancestor_driver_id = u.id
             WHERE drt.descendant_driver_id = $1 AND drt.depth <= $2
             ORDER BY drt.depth ASC`,
            [driverUserId, maxDepth]
        );
        return res.rows;
    }
};

module.exports = DriverModel;
