const db = require("../config/db");

const DocumentModel = {
    async upsertDocument({ driver_profile_id, document_type, document_url, expiry_date = null }) {
        const res = await db.query(
            `INSERT INTO driver_documents (
                driver_profile_id, document_type, document_url, expiry_date, status
            ) VALUES ($1, $2, $3, $4, 'pending')
            ON CONFLICT (driver_profile_id, document_type) DO UPDATE SET
                document_url = EXCLUDED.document_url,
                expiry_date = COALESCE(EXCLUDED.expiry_date, driver_documents.expiry_date),
                status = 'pending',
                rejection_reason = NULL,
                updated_at = CURRENT_TIMESTAMP
            RETURNING *`,
            [driver_profile_id, document_type, document_url, expiry_date]
        );
        return res.rows[0];
    },

    async getDocumentsByProfileId(driverProfileId) {
        const res = await db.query(
            "SELECT * FROM driver_documents WHERE driver_profile_id = $1 ORDER BY created_at ASC",
            [driverProfileId]
        );
        return res.rows;
    },

    async updateDocumentStatus(documentId, { status, rejection_reason = null, adminId = null, driverProfileId = null }) {
        const params = [documentId, status, rejection_reason, adminId];
        let driverFilter = "";
        if (driverProfileId) {
            params.push(driverProfileId);
            driverFilter = ` AND driver_profile_id = $${params.length}`;
        }

        const res = await db.query(
            `UPDATE driver_documents
             SET status = $2,
                 rejection_reason = $3,
                 verified_by_admin_id = $4,
                 verified_at = CURRENT_TIMESTAMP,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1${driverFilter}
             RETURNING *`,
            params
        );
        return res.rows[0] || null;
    }
};

module.exports = DocumentModel;
