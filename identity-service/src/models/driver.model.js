const db = require("../config/db");
const paymentDb = require("../config/paymentDb");

const DRIVER_RIDE_SETTINGS_KEY = "sasti-sawari-driver-ride-settings";
const WALLET_SYNC_RETRY_DELAYS_MS = [5000, 15000, 45000];
const pendingRetryTimers = new Map();

let walletSyncColsEnsured = false;
async function ensureWalletSyncColumns() {
    if (walletSyncColsEnsured) return;
    walletSyncColsEnsured = true;
    try {
        await db.query("ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS wallet_sync_pending BOOLEAN DEFAULT FALSE");
        await db.query("ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS wallet_sync_version BIGINT DEFAULT 0");
        await db.query("ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS wallet_sync_error TEXT");
        await db.query("ALTER TABLE driver_profiles ADD COLUMN IF NOT EXISTS wallet_synced_at TIMESTAMP WITH TIME ZONE");
    } catch {
        // Ignore if schema not initialized yet
    }
}

function clearPendingSyncTimer(driverProfileId) {
    const existing = pendingRetryTimers.get(driverProfileId);
    if (existing) {
        clearTimeout(existing);
        pendingRetryTimers.delete(driverProfileId);
    }
}

async function readAuthoritativeSyncState(driverProfileId) {
    const res = await db.query(
        `SELECT dp.id, dp.user_id, dp.wallet_sync_pending, COALESCE(dp.wallet_sync_version, 0) AS wallet_sync_version, u.is_driver_verified
         FROM driver_profiles dp
         JOIN users u ON u.id = dp.user_id
         WHERE dp.id = $1
         LIMIT 1`,
        [driverProfileId]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
        id: row.id,
        userId: row.user_id,
        syncPending: Boolean(row.wallet_sync_pending),
        syncVersion: Number(row.wallet_sync_version || 0),
        isVerified: row.is_driver_verified === true
    };
}

async function markWalletSyncResult(driverProfileId, { pending, errorMessage = null, expectedVersion = null }) {
    try {
        await ensureWalletSyncColumns();
        if (expectedVersion !== null && expectedVersion !== undefined) {
            const res = await db.query(
                `UPDATE driver_profiles
                 SET wallet_sync_pending = $2,
                     wallet_sync_error = $3,
                     wallet_synced_at = CASE WHEN $2 = FALSE THEN CURRENT_TIMESTAMP ELSE wallet_synced_at END,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                   AND COALESCE(wallet_sync_version, 0) = $4
                 RETURNING id`,
                [driverProfileId, Boolean(pending), errorMessage, Number(expectedVersion)]
            );
            return Boolean(res.rows[0]);
        }

        const res = await db.query(
            `UPDATE driver_profiles
             SET wallet_sync_pending = $2,
                 wallet_sync_error = $3,
                 wallet_synced_at = CASE WHEN $2 = FALSE THEN CURRENT_TIMESTAMP ELSE wallet_synced_at END,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING id`,
            [driverProfileId, Boolean(pending), errorMessage]
        );
        return Boolean(res.rows[0]);
    } catch (err) {
        console.error("[WALLET_THRESHOLD_SYNC_TRACKING_ERROR]", {
            driverProfileId,
            error: err.message
        });
        return false;
    }
}

function scheduleWalletThresholdRetry(driverProfileId, userId, attemptIndex) {
    if (attemptIndex >= WALLET_SYNC_RETRY_DELAYS_MS.length) {
        return;
    }
    clearPendingSyncTimer(driverProfileId);
    const delayMs = WALLET_SYNC_RETRY_DELAYS_MS[attemptIndex];
    const timer = setTimeout(() => {
        pendingRetryTimers.delete(driverProfileId);
        attemptDriverWalletThresholdSync(driverProfileId, userId, { attemptIndex: attemptIndex + 1 }).catch(() => {});
    }, delayMs);
    if (typeof timer.unref === "function") {
        timer.unref();
    }
    pendingRetryTimers.set(driverProfileId, timer);
}

async function attemptDriverWalletThresholdSync(driverProfileId, userId, { attemptIndex = 0 } = {}) {
    clearPendingSyncTimer(driverProfileId);
    let capturedVersion = null;
    try {
        const initialState = await readAuthoritativeSyncState(driverProfileId);
        if (!initialState) {
            return { synced: false, skipped: true, reason: "profile_not_found" };
        }
        if (!initialState.syncPending) {
            return { synced: true, skipped: true, reason: "already_synced" };
        }
        capturedVersion = initialState.syncVersion;

        const syncResult = await paymentDb.syncDriverWalletThreshold({
            userId,
            resolveLatestSyncState: () => readAuthoritativeSyncState(driverProfileId)
        });
        if (syncResult && syncResult.skipped) {
            return syncResult;
        }

        const versionToClear = syncResult?.syncVersion != null ? syncResult.syncVersion : capturedVersion;
        const casMatched = await markWalletSyncResult(driverProfileId, {
            pending: false,
            errorMessage: null,
            expectedVersion: versionToClear
        });

        // Another replica updated approval status concurrently while this sync ran; trigger a follow-up sync for the newer version
        if (!casMatched) {
            const latestAfter = await readAuthoritativeSyncState(driverProfileId);
            if (latestAfter && latestAfter.syncPending && latestAfter.syncVersion !== versionToClear) {
                return attemptDriverWalletThresholdSync(driverProfileId, userId, { attemptIndex });
            }
        }
        return syncResult;
    } catch (err) {
        const latestOnErr = await readAuthoritativeSyncState(driverProfileId).catch(() => null);
        const failVersion = latestOnErr ? latestOnErr.syncVersion : capturedVersion;
        console.error("[WALLET_THRESHOLD_SYNC_FAILED]", {
            driverProfileId,
            userId,
            syncVersion: failVersion,
            attempt: attemptIndex + 1,
            error: err.message
        });
        await markWalletSyncResult(driverProfileId, {
            pending: true,
            errorMessage: err.message,
            expectedVersion: failVersion
        });
        scheduleWalletThresholdRetry(driverProfileId, userId, attemptIndex);
        return { synced: false, error: err.message };
    }
}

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
        let profile;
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
            profile = res.rows[0];
        } else {
            const res = await db.query(
                `INSERT INTO driver_profiles (
                    user_id, cnic_number, license_number, license_expiry_date, approval_status
                ) VALUES ($1, $2, $3, $4, 'pending')
                RETURNING *`,
                [userId, cnic_number, license_number, license_expiry_date]
            );
            profile = res.rows[0];
        }

        await this.syncReferralHierarchy(userId);
        return profile;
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
        await ensureWalletSyncColumns();
        const client = await db.pool.connect();
        let driverProfile;
        let shouldSyncWallet = false;
        let nextIsVerified = false;
        try {
            await client.query("BEGIN");

            const priorRes = await client.query(
                `SELECT dp.id, dp.user_id, dp.approval_status, u.is_driver_verified
                 FROM driver_profiles dp
                 JOIN users u ON u.id = dp.user_id
                 WHERE dp.id = $1
                 FOR UPDATE`,
                [driverProfileId]
            );
            const prior = priorRes.rows[0];
            if (!prior) throw new Error("Driver profile not found");

            const wasVerified = Boolean(prior.is_driver_verified);
            const isApproved = status === "approved";
            // Downgrade only when explicitly rejecting/revoking a previously approved driver; routine 'pending' transitions must not downgrade
            const isExplicitRevocation = status === "rejected" && wasVerified;
            nextIsVerified = isApproved ? true : (isExplicitRevocation ? false : wasVerified);
            shouldSyncWallet = isApproved || isExplicitRevocation;

            const res = await client.query(
                `UPDATE driver_profiles
                 SET approval_status = $2,
                     rejection_reason = $3,
                     reviewed_by_admin_id = $4,
                     reviewed_at = CURRENT_TIMESTAMP,
                     wallet_sync_pending = CASE WHEN $5 = TRUE THEN TRUE ELSE wallet_sync_pending END,
                     wallet_sync_version = CASE WHEN $5 = TRUE THEN COALESCE(wallet_sync_version, 0) + 1 ELSE COALESCE(wallet_sync_version, 0) END,
                     wallet_sync_error = CASE WHEN $5 = TRUE THEN NULL ELSE wallet_sync_error END,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1
                 RETURNING *`,
                [driverProfileId, status, rejection_reason, adminId, shouldSyncWallet]
            );

            driverProfile = res.rows[0];

            await client.query(
                `UPDATE users
                 SET is_driver_verified = $2,
                     primary_role = CASE WHEN $3 = TRUE THEN 'driver' ELSE primary_role END,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1`,
                [driverProfile.user_id, nextIsVerified, isApproved]
            );

            await client.query("COMMIT");
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }

        if (nextIsVerified) {
            await this.syncReferralHierarchy(driverProfile.user_id);
        }
        if (shouldSyncWallet) {
            await attemptDriverWalletThresholdSync(driverProfile.id, driverProfile.user_id);
        }
        return driverProfile;
    },

    async reconcilePendingWalletSyncs({ batchSize = 100, limit = null } = {}) {
        if (!paymentDb.pool) return { processed: 0, succeeded: 0, failed: 0 };
        await ensureWalletSyncColumns();

        const effectiveBatchSize = Math.max(1, Math.min(Number(batchSize || limit || 100), 500));
        const attemptedIds = [];
        let processed = 0;
        let succeeded = 0;
        let failed = 0;

        while (true) {
            const res = await db.query(
                `SELECT dp.id, dp.user_id
                 FROM driver_profiles dp
                 WHERE dp.wallet_sync_pending = TRUE
                   AND (cardinality($2::uuid[]) = 0 OR NOT (dp.id = ANY($2::uuid[])))
                 ORDER BY dp.updated_at ASC, dp.id ASC
                 LIMIT $1`,
                [effectiveBatchSize, attemptedIds]
            );

            if (!res.rows.length) {
                break;
            }

            for (const row of res.rows) {
                attemptedIds.push(row.id);
                processed += 1;
                const out = await attemptDriverWalletThresholdSync(row.id, row.user_id, {
                    attemptIndex: WALLET_SYNC_RETRY_DELAYS_MS.length
                });
                if (out?.synced) succeeded += 1;
                else failed += 1;
            }

            if (res.rows.length < effectiveBatchSize) {
                break;
            }
        }

        return { processed, succeeded, failed };
    },

    stopPendingWalletSyncTimers() {
        for (const timer of pendingRetryTimers.values()) {
            clearTimeout(timer);
        }
        pendingRetryTimers.clear();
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
    async syncReferralHierarchy(userId) {
        if (!userId) return;
        await db.query(
            `WITH RECURSIVE uplines AS (
                SELECT u.referred_by_user_id AS ancestor_id,
                       1 AS depth,
                       ARRAY[u.id, u.referred_by_user_id] AS visited
                FROM users u
                WHERE u.id = $1
                  AND u.referred_by_user_id IS NOT NULL
                  AND u.referred_by_user_id <> u.id

                UNION ALL

                SELECT parent.referred_by_user_id AS ancestor_id,
                       up.depth + 1 AS depth,
                       up.visited || parent.referred_by_user_id
                FROM uplines up
                JOIN users parent ON parent.id = up.ancestor_id
                WHERE up.depth < 20
                  AND parent.referred_by_user_id IS NOT NULL
                  AND NOT (parent.referred_by_user_id = ANY(up.visited))
            )
            INSERT INTO driver_referral_tree (ancestor_driver_id, descendant_driver_id, depth)
            SELECT ancestor_id, $1, depth
            FROM uplines
            ON CONFLICT (ancestor_driver_id, descendant_driver_id) DO NOTHING`,
            [userId]
        );
    },

    async addReferralClosure(referrerUserId, newDriverUserId) {
        await this.syncReferralHierarchy(newDriverUserId);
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
