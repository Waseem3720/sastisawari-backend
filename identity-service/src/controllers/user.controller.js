const UserModel = require("../models/user.model");
const { success, error } = require("../utils/response");
const { isValidCloudinaryUrl } = require("../utils/mediaValidation");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const UserController = {
    // PUT /api/v1/users/profile
    async updateProfile(req, res) {
        try {
            const { full_name, avatar_url, gender, date_of_birth } = req.body;

            // avatar_url must come from the media upload endpoint (HTTPS Cloudinary delivery URL).
            // Null/empty means "leave unchanged" (the model uses COALESCE).
            if (avatar_url !== undefined && avatar_url !== null && String(avatar_url).trim() !== "") {
                if (!isValidCloudinaryUrl(avatar_url)) {
                    return error(res, "avatar_url must be an HTTPS Cloudinary URL returned by the media upload endpoint", 400);
                }
            }

            const updated = await UserModel.updateProfile(req.user.id, {
                full_name,
                avatar_url,
                gender,
                date_of_birth
            });

            return success(res, "Profile updated successfully", updated);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/users/emergency-contacts
    async getEmergencyContacts(req, res) {
        try {
            const contacts = await UserModel.getEmergencyContacts(req.user.id);
            return success(res, "Emergency contacts retrieved", contacts);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/users/emergency-contacts
    async addEmergencyContact(req, res) {
        try {
            const { contact_name, phone_number, relationship, auto_share_sos, auto_share_night_trips, auto_share_intercity } = req.body;

            if (!contact_name || !phone_number) {
                return error(res, "Contact name and phone number are required", 400);
            }

            const newContact = await UserModel.addEmergencyContact(req.user.id, {
                contact_name,
                phone_number,
                relationship,
                auto_share_sos,
                auto_share_night_trips,
                auto_share_intercity
            });

            return success(res, "Emergency contact added successfully", newContact, 201);
        } catch (err) {
            return error(res, err.message, 400);
        }
    },

    // DELETE /api/v1/users/emergency-contacts/:id
    async deleteEmergencyContact(req, res) {
        try {
            const contactId = String(req.params.id || "").trim();
            if (!UUID_REGEX.test(contactId)) {
                return error(res, "Valid emergency contact ID UUID is required", 400);
            }
            const deleted = await UserModel.deleteEmergencyContact(req.user.id, contactId);

            if (!deleted) {
                return error(res, "Contact not found or does not belong to you", 404);
            }

            return success(res, "Emergency contact removed successfully", { id: contactId });
        } catch (err) {
            return error(res, err.message, 500);
        }
    }
};

module.exports = UserController;
