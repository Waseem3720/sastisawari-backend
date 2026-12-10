const crypto = require("crypto");
const db = require("../config/db");
const paymentDb = require("../config/paymentDb");
const UserModel = require("../models/user.model");
const DriverModel = require("../models/driver.model");
const { formatPakistaniPhone, isValidOTP } = require("../validators/auth.validator");
const { generateToken } = require("../utils/jwt");
const { generateReferralCode } = require("../utils/password");
const { loadDecryptedSetting } = require("../utils/providerSettings");
const {
    GOOGLE_GENERAL_KEY,
    authenticateGoogleCredential
} = require("../utils/googleOAuth");
const { success, error } = require("../utils/response");

const WHATSAPP_OTP_SETTINGS_KEY = "sasti-sawari-whatsapp-otp";

(async () => {
    try {
        await db.query(`CREATE TABLE IF NOT EXISTS otp_verifications (
            phone_number VARCHAR(15) PRIMARY KEY,
            otp_code VARCHAR(10) NOT NULL,
            expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
            created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        )`);
    } catch (err) {
        console.error("OTP table init failed:", err.message);
    }
})();

async function getOtpSettings() {
    const value = await loadDecryptedSetting(WHATSAPP_OTP_SETTINGS_KEY);

    if (!value) {
        const err = new Error("WhatsApp OTP settings are not configured in Dashboard Settings.");
        err.statusCode = 503;
        throw err;
    }
    if (!value.enabled) {
        const err = new Error("WhatsApp OTP is disabled in Dashboard Settings.");
        err.statusCode = 503;
        throw err;
    }

    const accessToken = String(value.accessToken || "").trim();
    const phoneNumberId = String(value.phoneNumberId || "").trim();
    const businessAccountId = String(value.businessAccountId || "").trim();
    const templateName = String(value.templateName || "").trim();
    const templateLanguage = String(value.templateLanguage || "").trim();
    const graphVersion = String(value.graphVersion || "").trim();
    const expiryMinutes = Number(value.otpExpiryMinutes);

    const missing = [];
    if (!accessToken) missing.push("accessToken");
    if (!phoneNumberId) missing.push("phoneNumberId");
    if (!templateName) missing.push("templateName");
    if (!templateLanguage) missing.push("templateLanguage");
    if (!graphVersion) missing.push("graphVersion");
    if (!Number.isInteger(expiryMinutes) || expiryMinutes < 1) missing.push("otpExpiryMinutes");

    if (missing.length) {
        const err = new Error(`WhatsApp OTP settings in Dashboard are incomplete or invalid: ${missing.join(", ")}`);
        err.statusCode = 503;
        throw err;
    }

    return {
        accessToken,
        phoneNumberId,
        businessAccountId,
        templateName,
        templateLanguage,
        graphVersion,
        expiryMinutes,
        includeUrlButton: value.includeUrlButton
    };
}

async function sendWhatsAppOtp(phone, otp, settings) {
    const graphBase = (process.env.WHATSAPP_API_BASE_URL || "https://graph.facebook.com").replace(/\/+$/, "");
    const endpoint = `${graphBase}/${settings.graphVersion}/${settings.phoneNumberId}/messages`;
    const components = [
        {
            type: "body",
            parameters: [{ type: "text", text: otp }]
        }
    ];
    if (settings.includeUrlButton !== false) {
        components.push({
            type: "button",
            sub_type: "url",
            index: "0",
            parameters: [{ type: "text", text: otp }]
        });
    }

    const response = await fetch(endpoint, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${settings.accessToken}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({
            messaging_product: "whatsapp",
            to: phone.replace(/^\+/, ""),
            type: "template",
            template: {
                name: settings.templateName,
                language: { code: settings.templateLanguage },
                components
            }
        }),
        signal: AbortSignal.timeout(10000)
    });

    if (!response.ok) {
        const body = await response.text().catch(() => "");
        const err = new Error(`WhatsApp Cloud API error (${response.status}): ${body || response.statusText}`);
        err.statusCode = 502;
        throw err;
    }

    return response.json().catch(() => ({}));
}

const AuthController = {
    // POST /api/v1/auth/request-otp
    async requestOTP(req, res) {
        try {
            const { phone } = req.body;
            const formattedPhone = formatPakistaniPhone(phone);

            if (!formattedPhone) {
                return error(res, "Invalid Pakistani phone number. Please enter a valid 10-digit number (e.g. 03001234567 or 3001234567).", 400);
            }

            const otpSettings = await getOtpSettings();
            const otp = String(crypto.randomInt(100000, 1000000));
            const expiresInSeconds = otpSettings.expiryMinutes * 60;
            const expiresAt = new Date(Date.now() + expiresInSeconds * 1000);

            await db.query("DELETE FROM otp_verifications WHERE expires_at < CURRENT_TIMESTAMP");
            await db.query(
                `INSERT INTO otp_verifications (phone_number, otp_code, expires_at)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (phone_number) DO UPDATE SET
                    otp_code = EXCLUDED.otp_code,
                    expires_at = EXCLUDED.expires_at,
                    created_at = CURRENT_TIMESTAMP`,
                [formattedPhone, otp, expiresAt]
            );

            try {
                await sendWhatsAppOtp(formattedPhone, otp, otpSettings);
            } catch (sendErr) {
                await db.query("DELETE FROM otp_verifications WHERE phone_number = $1", [formattedPhone]);
                return error(res, sendErr.message, sendErr.statusCode || 502);
            }

            return success(res, "OTP sent successfully to your mobile number.", {
                phone: formattedPhone,
                expires_in_seconds: expiresInSeconds
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    },

    // POST /api/v1/auth/verify-otp
    async verifyOTP(req, res) {
        try {
            const { phone, otp, referral_code, initial_role = "passenger", full_name } = req.body;
            const formattedPhone = formatPakistaniPhone(phone);

            if (!formattedPhone) {
                return error(res, "Invalid phone number format", 400);
            }

            if (!otp || !isValidOTP(otp)) {
                return error(res, "Please provide a valid 6-digit OTP code", 400);
            }

            const otpRes = await db.query(
                "SELECT otp_code, expires_at FROM otp_verifications WHERE phone_number = $1",
                [formattedPhone]
            );
            const stored = otpRes.rows[0];

            if (!stored || stored.otp_code !== otp) {
                return error(res, "Invalid OTP code entered", 400);
            }
            if (Date.now() > new Date(stored.expires_at).getTime()) {
                await db.query("DELETE FROM otp_verifications WHERE phone_number = $1", [formattedPhone]);
                return error(res, "OTP has expired. Please request a new code.", 400);
            }

            await db.query("DELETE FROM otp_verifications WHERE phone_number = $1", [formattedPhone]);

            // Find or create user
            let user = await UserModel.findByPhone(formattedPhone);
            let isNewUser = false;

            if (user && user.status !== "active") {
                return error(res, `Account is ${user.status}. Please contact support.`, 403);
            }

            if (!user) {
                isNewUser = true;
                let referrer = null;
                let referrerUserId = null;

                // Validate referral code if provided
                if (referral_code) {
                    referrer = await UserModel.findByReferralCode(String(referral_code).trim().toUpperCase());
                    if (referrer) {
                        referrerUserId = referrer.id;
                    }
                }

                // Generate unique referral code for this new user
                const newReferralCode = generateReferralCode();

                user = await UserModel.createUser({
                    phone_number: formattedPhone,
                    full_name: full_name || null,
                    referral_code: newReferralCode,
                    referred_by_user_id: referrerUserId,
                    primary_role: initial_role === "driver" ? "driver" : "passenger"
                });

                // If user registered as driver and has an upline referrer, build the transitive MLM closure
                if (referrerUserId && initial_role === "driver") {
                    await DriverModel.addReferralClosure(referrerUserId, user.id);
                }

                if (referrer) {
                    void paymentDb.awardSignupReferralCredit({ referrer, newUser: user });
                }
            }

            // Generate JWT Token
            const token = generateToken({
                id: user.id,
                phone: user.phone_number,
                primary_role: user.primary_role,
                is_driver_verified: user.is_driver_verified
            });

            return success(res, isNewUser ? "Account registered successfully" : "Logged in successfully", {
                token,
                user: {
                    id: user.id,
                    phone_number: user.phone_number,
                    full_name: user.full_name,
                    email: user.email,
                    avatar_url: user.avatar_url,
                    primary_role: user.primary_role,
                    is_phone_verified: user.is_phone_verified,
                    is_driver_verified: user.is_driver_verified,
                    referral_code: user.referral_code,
                    rating_avg: user.rating_avg,
                    total_trips_completed: user.total_trips_completed
                },
                is_new_user: isNewUser
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/users/me
    async getMe(req, res) {
        try {
            const user = await UserModel.findById(req.user.id);
            if (!user) return error(res, "User not found", 404);

            let driverProfile = null;
            if (user.primary_role === "driver" || user.is_driver_verified) {
                driverProfile = await DriverModel.findByUserId(user.id);
            }

            return success(res, "User profile retrieved", {
                user,
                driver_profile: driverProfile
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/users/switch-role
    async switchRole(req, res) {
        try {
            const { target_role } = req.body;
            if (!["passenger", "driver"].includes(target_role)) {
                return error(res, "Invalid target role. Choose 'passenger' or 'driver'.", 400);
            }

            const user = await UserModel.findById(req.user.id);
            if (!user) return error(res, "User not found", 404);

            // Switching to driver ensures profile and referral hierarchy exist so driver can proceed to KYC
            if (target_role === "driver") {
                let profileCreated = false;
                if (!user.is_driver_verified) {
                    const profile = await DriverModel.findByUserId(user.id);
                    if (!profile) {
                        await DriverModel.createOrUpdateProfile(user.id, {});
                        profileCreated = true;
                    }
                }
                if (!profileCreated) {
                    await DriverModel.syncReferralHierarchy(user.id);
                }
            }

            const updated = await UserModel.updateRole(user.id, target_role);

            // Re-issue token with updated role
            const newToken = generateToken({
                id: updated.id,
                phone: updated.phone_number,
                primary_role: updated.primary_role,
                is_driver_verified: updated.is_driver_verified
            });

            return success(res, `Switched to ${target_role} mode successfully`, {
                token: newToken,
                primary_role: updated.primary_role,
                is_driver_verified: updated.is_driver_verified
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // GET /api/v1/auth/config — safe public OAuth client ID & active auth providers (no secrets)
    async getAuthConfig(req, res) {
        try {
            const general = await loadDecryptedSetting(GOOGLE_GENERAL_KEY);
            const clientId = String(general?.clientId || "").trim();
            const googleEnabled = Boolean(clientId) && general?.googleEnabled !== false;

            return success(res, "Public authentication configuration retrieved", {
                whatsapp_otp_supported: true,
                google: {
                    enabled: googleEnabled,
                    client_id: googleEnabled ? clientId : null,
                    android_client_id: googleEnabled && general?.androidClientId ? String(general.androidClientId).trim() : null,
                    ios_client_id: googleEnabled && general?.iosClientId ? String(general.iosClientId).trim() : null,
                    redirect_uri: googleEnabled && general?.redirectUri ? String(general.redirectUri).trim() : null
                }
            });
        } catch (err) {
            return error(res, err.message, 500);
        }
    },

    // POST /api/v1/auth/google — Passenger/Driver Google OAuth Sign-In (verifies real Google ID token / auth code)
    async googleLogin(req, res) {
        try {
            const { id_token, code, redirect_uri, initial_role = "passenger", referral_code } = req.body || {};
            if (!id_token && !code) {
                return error(res, "Google id_token or authorization code is required", 400);
            }
            if (!["passenger", "driver"].includes(initial_role)) {
                return error(res, "Invalid role. Only 'passenger' or 'driver' registration is allowed.", 400);
            }

            const googleProfile = await authenticateGoogleCredential({ id_token, code, redirect_uri });

            let user = await UserModel.findByGoogleSub(googleProfile.sub);
            let isNewUser = false;

            if (!user) {
                const emailMatch = await UserModel.findByEmail(googleProfile.email);
                if (emailMatch) {
                    if (!["passenger", "driver"].includes(emailMatch.primary_role)) {
                        return error(res, "Administrative accounts must sign in through the Admin Login portal", 403);
                    }
                    user = await UserModel.linkGoogleAccount(emailMatch.id, {
                        google_sub: googleProfile.sub,
                        full_name: googleProfile.name,
                        avatar_url: googleProfile.picture
                    });
                }
            }

            if (user && user.status !== "active") {
                return error(res, `Account is ${user.status}. Please contact support.`, 403);
            }

            if (!user) {
                isNewUser = true;
                let referrer = null;
                let referrerUserId = null;
                if (referral_code) {
                    referrer = await UserModel.findByReferralCode(String(referral_code).trim().toUpperCase());
                    if (referrer) referrerUserId = referrer.id;
                }

                user = await UserModel.createUser({
                    phone_number: null,
                    email: googleProfile.email,
                    google_sub: googleProfile.sub,
                    full_name: googleProfile.name,
                    avatar_url: googleProfile.picture,
                    auth_provider: "google",
                    is_phone_verified: false,
                    is_email_verified: true,
                    referral_code: generateReferralCode(),
                    referred_by_user_id: referrerUserId,
                    primary_role: initial_role
                });

                if (referrerUserId && initial_role === "driver") {
                    await DriverModel.addReferralClosure(referrerUserId, user.id);
                }

                if (referrer) {
                    void paymentDb.awardSignupReferralCredit({ referrer, newUser: user });
                }
            }

            const token = generateToken({
                id: user.id,
                phone: user.phone_number || null,
                primary_role: user.primary_role,
                is_driver_verified: user.is_driver_verified
            });

            return success(res, isNewUser ? "Google account registered successfully" : "Signed in with Google successfully", {
                token,
                user: {
                    id: user.id,
                    phone_number: user.phone_number,
                    full_name: user.full_name,
                    email: user.email,
                    avatar_url: user.avatar_url,
                    primary_role: user.primary_role,
                    is_phone_verified: user.is_phone_verified,
                    is_email_verified: user.is_email_verified,
                    is_driver_verified: user.is_driver_verified,
                    referral_code: user.referral_code,
                    rating_avg: user.rating_avg,
                    total_trips_completed: user.total_trips_completed
                },
                is_new_user: isNewUser
            });
        } catch (err) {
            return error(res, err.message, err.statusCode || 500);
        }
    }
};

module.exports = AuthController;
