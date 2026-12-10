const DriverModel = require("../models/driver.model");
const DocumentModel = require("../models/document.model");
const UserModel = require("../models/user.model");
const { formatCNIC } = require("../validators/driver.validator");
const { success, error } = require("../utils/response");
const { ALLOWED_DOCUMENT_TYPES, isValidCloudinaryUrl, isValidIsoDate } = require("../utils/mediaValidation");

const DriverController = {
    // POST /api/v1/driver/profile (Step 1: Profile & Step 3: CNIC)
    async submitProfile(req, res) {
        try {
            const { full_name, avatar_url, date_of_birth, cnic_number, license_number, license_expiry_date } = req.body;

            const formattedCNIC = cnic_number ? formatCNIC(cnic_number) : null;
            if (cnic_number && !formattedCNIC) {
                return error(res, "Invalid Pakistani CNIC format (must be 13 digits, e.g. 12345-1234567-1)", 400);
            }

            // Avatar must come from the media upload endpoint (HTTPS Cloudinary delivery URL).
            if (avatar_url !== undefined && avatar_url !== null && String(avatar_url).trim() !== "") {
                if (!isValidCloudinaryUrl(avatar_url)) {
                    return error(res, "avatar_url must be an HTTPS Cloudinary URL returned by the media upload endpoint", 400);
                }
            }

            if (license_expiry_date !== undefined && license_expiry_date !== null && String(license_expiry_date).trim() !== "") {
                if (!isValidIsoDate(license_expiry_date)) {
                    return error(res, "license_expiry_date must be a valid date in YYYY-MM-DD format", 400);
                }
            }

            // Update user details (name, avatar, DOB)
            await UserModel.updateProfile(req.user.id, {
                full_name,
                avatar_url,
                date_of_birth
            });

            // Upsert driver profile
            let profile = await DriverModel.createOrUpdateProfile(req.user.id, {
                cnic_number: formattedCNIC,
                license_number,
                license_expiry_date
            });
            const autoApproved = await DriverModel.evaluateAutoApproval(req.user.id);
            if (autoApproved) profile = autoApproved;

            return success(res, "Driver profile updated successfully", profile);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/driver/documents (Step 2: License, Step 3: CNIC photos, Step 5: Police Cert)
    async uploadDocument(req, res) {
        try {
            const { document_type, document_url, expiry_date } = req.body;

            if (!document_type || !ALLOWED_DOCUMENT_TYPES.includes(document_type)) {
                return error(res, `Invalid document type. Allowed: ${ALLOWED_DOCUMENT_TYPES.join(", ")}`, 400);
            }

            if (!document_url) {
                return error(res, "Document URL is required", 400);
            }

            // Documents must be uploaded through /api/v1/media/upload first.
            if (!isValidCloudinaryUrl(document_url)) {
                return error(res, "document_url must be an HTTPS Cloudinary URL returned by the media upload endpoint", 400);
            }

            if (expiry_date !== undefined && expiry_date !== null && String(expiry_date).trim() !== "") {
                if (!isValidIsoDate(expiry_date)) {
                    return error(res, "expiry_date must be a valid date in YYYY-MM-DD format", 400);
                }
            }

            let profile = await DriverModel.findByUserId(req.user.id);
            if (!profile) {
                profile = await DriverModel.createOrUpdateProfile(req.user.id, {});
            }

            const doc = await DocumentModel.upsertDocument({
                driver_profile_id: profile.id,
                document_type,
                document_url,
                expiry_date
            });
            await DriverModel.evaluateAutoApproval(req.user.id);

            return success(res, `${document_type} uploaded successfully`, doc);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/driver/vehicle (Step 4: Vehicle Registration)
    async registerVehicle(req, res) {
        try {
            const { vehicle_type_id, brand_id, model_id, license_plate, color, model_year } = req.body;

            if (!vehicle_type_id || !brand_id || !model_id || !license_plate || !color || !model_year) {
                return error(res, "All vehicle fields (type, brand, model, plate, color, year) are required", 400);
            }

            let profile = await DriverModel.findByUserId(req.user.id);
            if (!profile) {
                profile = await DriverModel.createOrUpdateProfile(req.user.id, {});
            }

            const vehicle = await DriverModel.saveVehicle(profile.id, {
                vehicle_type_id,
                brand_id,
                model_id,
                license_plate: license_plate.toUpperCase().trim(),
                color,
                model_year: parseInt(model_year, 10)
            });
            await DriverModel.evaluateAutoApproval(req.user.id);

            return success(res, "Vehicle registered successfully", vehicle);
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/driver/status (Inspect onboarding progress & approval status)
    async getStatus(req, res) {
        try {
            const user = await UserModel.findById(req.user.id);
            const profile = await DriverModel.findByUserId(req.user.id);

            if (!profile) {
                return success(res, "Onboarding not started", {
                    is_registered: false,
                    approval_status: "not_started",
                    is_driver_verified: false
                });
            }

            const documents = await DocumentModel.getDocumentsByProfileId(profile.id);
            const vehicles = await DriverModel.getVehicles(profile.id);

            // Calculate 5-step progress
            const hasProfile = Boolean(user.full_name && user.avatar_url);
            const hasLicense = documents.some(d => d.document_type === "license_front");
            const hasCNIC = Boolean(profile.cnic_number) && documents.some(d => d.document_type === "cnic_front");
            const hasVehicle = vehicles.length > 0;
            const hasPoliceCert = documents.some(d => d.document_type === "police_certificate");

            return success(res, "Driver status retrieved", {
                is_registered: true,
                approval_status: profile.approval_status,
                rejection_reason: profile.rejection_reason,
                is_driver_verified: user.is_driver_verified,
                is_online: profile.is_online,
                driver_tier: profile.driver_tier,
                steps_completed: {
                    step1_profile: hasProfile,
                    step2_license: hasLicense,
                    step3_cnic: hasCNIC,
                    step4_vehicle: hasVehicle,
                    step5_police_cert: hasPoliceCert
                },
                profile,
                documents,
                active_vehicle: vehicles.find(v => v.is_active_vehicle) || null
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // PUT /api/v1/driver/toggle-online (Go Online / Offline)
    async toggleOnline(req, res) {
        try {
            const { is_online } = req.body;
            if (typeof is_online !== "boolean") {
                return error(res, "is_online boolean flag is required", 400);
            }

            const updated = await DriverModel.toggleOnline(req.user.id, is_online);
            return success(res, is_online ? "Captain is now ONLINE" : "Captain is now OFFLINE", {
                is_online: updated.is_online
            });
        } catch (err) {
            return error(res, err.message, 403);
        }
    }
};

module.exports = DriverController;
