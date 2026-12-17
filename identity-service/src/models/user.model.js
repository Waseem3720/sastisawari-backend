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
        const normalized = email ? String(email).trim().toLowerCase() : "";
        if (!normalized) return null;
        const res = await db.query(
            "SELECT * FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1",
            [normalized]
        );
        return res.rows[0] || null;
    },

    async findByGoogleSub(googleSub) {
        if (!googleSub) return null;
        const res = await db.query(
            "SELECT * FROM users WHERE google_sub = $1 LIMIT 1",
            [googleSub]
        );
        return res.rows[0] || null;
    },

    async linkGoogleAccount(id, { google_sub, email = null, full_name = null, avatar_url = null }) {
        const normalizedEmail = email ? String(email).trim().toLowerCase() : null;
        const res = await db.query(
            `UPDATE users
             SET google_sub = $2,
                 email = COALESCE($3, email),
                 is_email_verified = TRUE,
                 full_name = COALESCE(full_name, $4),
                 avatar_url = COALESCE(avatar_url, $5),
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
               AND google_sub IS NULL
               AND status = 'active'
             RETURNING *`,
            [id, google_sub, normalizedEmail, full_name, avatar_url]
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
                email ? String(email).trim().toLowerCase() : null,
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

    async updateProfile(id, { full_name, avatar_url, gender, date_of_birth, email, is_email_verified }) {
        const normalizedEmail = email !== undefined && email !== null
            ? String(email).trim().toLowerCase()
            : null;
        const verifiedFlag = typeof is_email_verified === "boolean" ? is_email_verified : null;
        const res = await db.query(
            `UPDATE users 
             SET full_name = COALESCE($2, full_name),
                 avatar_url = COALESCE($3, avatar_url),
                 gender = COALESCE($4, gender),
                 date_of_birth = COALESCE($5, date_of_birth),
                 email = COALESCE($6, email),
                 is_email_verified = COALESCE($7, is_email_verified),
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING *`,
            [
                id,
                full_name ?? null,
                avatar_url ?? null,
                gender ?? null,
                date_of_birth ?? null,
                normalizedEmail,
                verifiedFlag
            ]
        );
        return res.rows[0];
    },

    toPublicUser(user) {
        if (!user) return null;
        const { google_sub, ...rest } = user;
        return {
            ...rest,
            is_phone_verified: Boolean(user.is_phone_verified),
            is_email_verified: Boolean(user.is_email_verified),
            is_driver_verified: Boolean(user.is_driver_verified),
            is_google_linked: Boolean(google_sub)
        };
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

    async listCustomers({ limit = 100, offset = 0, search = "" }) {
        let query = `SELECT id, full_name AS name, phone_number AS phone, email, gender, date_of_birth,
                            avatar_url AS image, status, (status = 'active') AS active,
                            auth_provider, (google_sub IS NOT NULL) AS is_google_linked,
                            is_phone_verified, is_email_verified,
                            rating_avg AS rating, total_trips_completed AS rides,
                            referral_code, created_at AS "memberSince"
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

    async findCustomerById(id) {
        const res = await db.query(
            `SELECT id, full_name, phone_number, email, gender, date_of_birth, avatar_url,
                    status, (status = 'active') AS active, auth_provider,
                    (google_sub IS NOT NULL) AS is_google_linked,
                    is_phone_verified, is_email_verified,
                    rating_avg, total_trips_completed, referral_code,
                    referred_by_user_id, created_at, updated_at
             FROM users
             WHERE id = $1 AND primary_role = 'passenger'
             LIMIT 1`,
            [id]
        );
        return res.rows[0] || null;
    },

    async updateCustomerAdmin(id, { full_name, phone_number, email, gender, avatar_url, is_email_verified }) {
        const setClauses = ["updated_at = CURRENT_TIMESTAMP"];
        const params = [id];

        if (full_name !== undefined) {
            params.push(full_name || null);
            setClauses.push(`full_name = $${params.length}`);
        }
        if (phone_number !== undefined) {
            params.push(phone_number || null);
            setClauses.push(`phone_number = $${params.length}`);
        }
        if (email !== undefined) {
            params.push(email ? String(email).trim().toLowerCase() : null);
            setClauses.push(`email = $${params.length}`);
        }
        if (typeof is_email_verified === "boolean") {
            params.push(is_email_verified);
            setClauses.push(`is_email_verified = $${params.length}`);
        }
        if (gender !== undefined) {
            params.push(gender || null);
            setClauses.push(`gender = $${params.length}`);
        }
        if (avatar_url !== undefined) {
            params.push(avatar_url || null);
            setClauses.push(`avatar_url = $${params.length}`);
        }

        const res = await db.query(
            `UPDATE users
             SET ${setClauses.join(", ")}
             WHERE id = $1 AND primary_role = 'passenger'
             RETURNING id, full_name, phone_number, email, gender, date_of_birth, avatar_url,
                       status, (status = 'active') AS active, auth_provider,
                       (google_sub IS NOT NULL) AS is_google_linked,
                       is_phone_verified, is_email_verified,
                       rating_avg, total_trips_completed, referral_code, created_at, updated_at`,
            params
        );
        return res.rows[0] || null;
    },

    async deleteCustomer(id) {
        const res = await db.query(
            "DELETE FROM users WHERE id = $1 AND primary_role = 'passenger' RETURNING id",
            [id]
        );
        return res.rows[0] || null;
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
