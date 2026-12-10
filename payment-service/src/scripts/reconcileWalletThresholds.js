require("dotenv").config();

const db = require("../config/db");
const identityDb = require("../config/identityDb");
const SettingsModel = require("../models/settings.model");

async function main() {
    const verifiedDriverIds = await identityDb.getVerifiedDriverUserIds();
    const summary = await SettingsModel.reconcileAllWalletThresholds({ verifiedDriverIds });
    console.log("Wallet negative threshold reconciliation completed:", summary);
}

if (require.main === module) {
    main()
        .catch((err) => {
            console.error("Wallet negative threshold reconciliation failed:", err.message);
            process.exitCode = 1;
        })
        .finally(async () => {
            await Promise.all([
                db.pool.end().catch(() => {}),
                ...(identityDb.pool ? [identityDb.pool.end().catch(() => {})] : [])
            ]);
        });
}

module.exports = { main };
