const db = require("../config/db");

const NotificationModel = {
    async logNotification({
        recipient_user_id,
        channel,
        title,
        body,
        delivery_status = "delivered",
        provider_response_id = null,
        metadata = null
    }) {
        const res = await db.query(
            `INSERT INTO notification_logs (
                recipient_user_id, channel, title, body, delivery_status, provider_response_id, metadata
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING *`,
            [recipient_user_id, channel, title, body, delivery_status, provider_response_id, metadata]
        );
        return res.rows[0];
    },

    async createPushCampaign({ title, description, target_audience, image_url = null, sent_by_admin_id, recipient_count = 0 }) {
        const res = await db.query(
            `INSERT INTO push_campaigns (
                title, description, target_audience, image_url, sent_by_admin_id, recipient_count
            ) VALUES ($1, $2, $3, $4, $5, $6)
            RETURNING *`,
            [title, description, target_audience, image_url, sent_by_admin_id, recipient_count]
        );
        return res.rows[0];
    },

    async getEmailTemplates() {
        const res = await db.query("SELECT * FROM email_templates WHERE is_active = TRUE ORDER BY template_key ASC");
        return res.rows;
    }
};

module.exports = NotificationModel;
