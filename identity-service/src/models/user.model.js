const db = require("../config/db");

const UserModel = {
    async findByPhone(phone) {
        const res = await db.query(
            "SELECT * FROM users WHERE phone_number = $1",
            [phone]
        );
        return res.rows[0] || null;
    },

    async findById(id) {
        const res = await db.query(
            "SELECT * FROM users WHERE id = $1",
            [id]
        );
        return res.rows[0] || null;
    },

    async findByEmail(email) {
        const res = await db.query(
            "SELECT * FROM users WHERE LOWER(email) = LOWER($1)",
            [email]
        );
        return res.rows[0] || null;
    },

    async findByGoogleSub(googleSub) {
        const res = await db.query(
            "SELECT * FROM users WHERE google_sub = $1",
            [googleSub]
        );
        return res.rows[0] || null;
    },

    async linkGoogleAccount(id, { google_sub, full_name = null, avatar_url = null }) {
        const res = await db.query(
            `UPDATE users
             SET google_sub = $2,
                 is_email_verified = TRUE,
                 full_name = COALESCE(full_name, $3),
                 avatar_url = COALESCE(avatar_url, $4),
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING *`,
            [id, google_sub, full_name, avatar_url]
        );
        return res.rows[0] || null;
    },

    async findByReferralCode(code) {
        const res = await db.query(
            "SELECT * FROM users WHERE referral_code = $1",
            [code]
        );
        return res.rows[0] || null;
    },

    async createUser({
        phone_number = null,
        full_name = null,
        email = null,
        google_sub = null,
        avatar_url = null,
        auth_provider = "phone",
        is_phone_verified = true,
        is_email_verified = false,
        referral_code,
        referred_by_user_id = null,
        primary_role = "passenger"
    }) {
        const res = await db.query(
            `INSERT INTO users (
                phone_number, full_name, email, google_sub, avatar_url, auth_provider,
                referral_code, referred_by_user_id, primary_role, is_phone_verified, is_email_verified
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            RETURNING *`,
            [
                phone_number || null,
                full_name || null,
                email || null,
                google_sub || null,
                avatar_url || null,
                auth_provider || "phone",
                referral_code,
                referred_by_user_id || null,
                primary_role,
                Boolean(is_phone_verified),
                Boolean(is_email_verified)
            ]
        );
        return res.rows[0];
    },

    async updateProfile(id, { full_name, avatar_url, gender, date_of_birth }) {
        const res = await db.query(
            `UPDATE users 
             SET full_name = COALESCE($2, full_name),
                 avatar_url = COALESCE($3, avatar_url),
                 gender = COALESCE($4, gender),
                 date_of_birth = COALESCE($5, date_of_birth),
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING *`,
            [id, full_name, avatar_url, gender, date_of_birth]
        );
        return res.rows[0];
    },

    async updateRole(id, role) {
        const res = await db.query(
            `UPDATE users 
             SET primary_role = $2, updated_at = CURRENT_TIMESTAMP 
             WHERE id = $1 
             RETURNING *`,
            [id, role]
        );
        return res.rows[0];
    },

    async setDriverVerified(id, isVerified) {
        const res = await db.query(
            `UPDATE users 
             SET is_driver_verified = $2, updated_at = CURRENT_TIMESTAMP 
             WHERE id = $1 
             RETURNING *`,
            [id, isVerified]
        );
        return res.rows[0];
    },

    async updateStatus(id, status) {
        const res = await db.query(
            `UPDATE users 
             SET status = $2, updated_at = CURRENT_TIMESTAMP 
             WHERE id = $1 
             RETURNING *`,
            [id, status]
        );
        return res.rows[0];
    },

    async listCustomers({ limit = 20, offset = 0, search = "" }) {
        let query = `SELECT id, full_name AS name, phone_number AS phone, email, gender, avatar_url AS image,
                            status, (status = 'active') AS active, 0 AS "walletBalance", 0 AS "loyaltyPoints",
                            rating_avg AS rating, total_trips_completed AS rides, referral_code, created_at AS "memberSince"
                     FROM users
                     WHERE primary_role = 'passenger'`;
        const params = [];

        if (search) {
            params.push(`%${search}%`);
            query += ` AND (full_name ILIKE $${params.length} OR phone_number ILIKE $${params.length} OR email ILIKE $${params.length})`;
        }

        query += ` ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
        params.push(limit, offset);

        const res = await db.query(query, params);
        return res.rows;
    },

    // Emergency Contacts
    async getEmergencyContacts(userId) {
        const res = await db.query(
            "SELECT * FROM emergency_contacts WHERE user_id = $1 ORDER BY created_at ASC",
            [userId]
        );
        return res.rows;
    },

    async addEmergencyContact(userId, { contact_name, phone_number, relationship, auto_share_sos = true, auto_share_night_trips = false, auto_share_intercity = false }) {
        // Enforce max 5 contacts rule (Passenger.md REG-9)
        const countRes = await db.query("SELECT COUNT(*) FROM emergency_contacts WHERE user_id = $1", [userId]);
        if (parseInt(countRes.rows[0].count, 10) >= 5) {
            throw new Error("Maximum of 5 emergency contacts allowed.");
        }

        const res = await db.query(
            `INSERT INTO emergency_contacts (
                user_id, contact_name, phone_number, relationship, auto_share_sos, auto_share_night_trips, auto_share_intercity
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING *`,
            [userId, contact_name, phone_number, relationship, auto_share_sos, auto_share_night_trips, auto_share_intercity]
        );
        return res.rows[0];
    },

    async deleteEmergencyContact(userId, contactId) {
        const res = await db.query(
            "DELETE FROM emergency_contacts WHERE id = $1 AND user_id = $2 RETURNING id",
            [contactId, userId]
        );
        return res.rows[0] || null;
    }
};

module.exports = UserModel;
