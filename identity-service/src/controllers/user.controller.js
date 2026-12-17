const UserModel = require("../models/user.model");
const { success, error } = require("../utils/response");
const { isValidCloudinaryUrl } = require("../utils/mediaValidation");
const { normalizeEmail, isValidEmail } = require("../validators/user.validator");
const { authenticateGoogleCredential } = require("../utils/googleOAuth");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const UserController = {
    // PUT /api/v1/users/profile
    async updateProfile(req, res) {
        try {
            const { full_name, avatar_url, gender, date_of_birth, email } = req.body || {};

            const currentUser = await UserModel.findById(req.user.id);
            if (!currentUser) {
                return error(res, "User not found", 404);
            }

            // avatar_url must come from the media upload endpoint (HTTPS Cloudinary delivery URL).
            // Null/empty means "leave unchanged" (the model uses COALESCE).
            if (avatar_url !== undefined && avatar_url !== null && String(avatar_url).trim() !== "") {
                if (!isValidCloudinaryUrl(avatar_url)) {
                    return error(res, "avatar_url must be an HTTPS Cloudinary URL returned by the media upload endpoint", 400);
                }
            }

            let emailToSave = null;
            let emailVerifiedToSave = null;

            if (email !== undefined && email !== null && String(email).trim() !== "") {
                if (typeof email !== "string") {
                    return error(res, "email must be a string", 400);
                }

                const normalizedEmail = normalizeEmail(email);
                if (!isValidEmail(normalizedEmail)) {
                    return error(res, "Please provide a valid email address (max 255 characters)", 400);
                }

                const currentEmail = normalizeEmail(currentUser.email);
                if (normalizedEmail !== currentEmail) {
                    if (currentUser.google_sub) {
                        return error(res, "Email is linked to Google Sign-In and cannot be changed", 403);
                    }

                    const existingOwner = await UserModel.findByEmail(normalizedEmail);
                    if (existingOwner && existingOwner.id !== req.user.id) {
                        return error(res, "Email is already in use by another account", 409);
                    }

                    emailToSave = normalizedEmail;
                    emailVerifiedToSave = false;
                }
            }

            const updated = await UserModel.updateProfile(req.user.id, {
                full_name,
                avatar_url,
                gender,
                date_of_birth,
                email: emailToSave,
                is_email_verified: emailVerifiedToSave
            });

            return success(res, "Profile updated successfully", UserModel.toPublicUser(updated));
        } catch (err) {
            if (err && err.code === "23505") {
                return error(res, "Email is already in use by another account", 409);
            }
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // POST /api/v1/users/link-google
    async linkGoogleAccount(req, res) {
        try {
            const { id_token, code, redirect_uri } = req.body || {};
            if (!id_token && !code) {
                return error(res, "Google id_token or authorization code is required", 400);
            }

            const currentUser = await UserModel.findById(req.user.id);
            if (!currentUser) {
                return error(res, "User not found", 404);
            }
            if (currentUser.status !== "active") {
                return error(res, `Account is ${currentUser.status}. Please contact support.`, 403);
            }
            if (!["passenger", "driver"].includes(currentUser.primary_role)) {
                return error(res, "Administrative accounts cannot link Google Sign-In", 403);
            }
            if (currentUser.google_sub) {
                return error(res, "This account is already linked to a Google account", 409);
            }

            const googleProfile = await authenticateGoogleCredential({ id_token, code, redirect_uri });

            const existingSubOwner = await UserModel.findByGoogleSub(googleProfile.sub);
            if (existingSubOwner && existingSubOwner.id !== currentUser.id) {
                return error(res, "This Google account is already linked to another user", 409);
            }

            const existingEmailOwner = await UserModel.findByEmail(googleProfile.email);
            if (existingEmailOwner && existingEmailOwner.id !== currentUser.id) {
                return error(res, "This Google email is already associated with another account", 409);
            }

            const linked = await UserModel.linkGoogleAccount(currentUser.id, {
                google_sub: googleProfile.sub,
                email: googleProfile.email,
                full_name: googleProfile.name,
                avatar_url: googleProfile.picture
            });

            if (!linked) {
                return error(res, "Account could not be linked because it is already linked or inactive", 409);
            }

            return success(res, "Google account linked successfully", {
                user: UserModel.toPublicUser(linked)
            });
        } catch (err) {
            if (err && err.code === "23505") {
                return error(res, "This Google account or email is already linked to another account", 409);
            }
            return error(res, err.message, err.statusCode || 500);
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
