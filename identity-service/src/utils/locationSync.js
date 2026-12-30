const { signInternalServiceToken } = require("./jwt");

async function syncDriverOnlineLocation(driverUserId, isOnline) {
    const baseUrl = String(process.env.LOCATION_SERVICE_URL || "").trim().replace(/\/+$/, "");
    if (!baseUrl || !driverUserId) return;

    try {
        const res = await fetch(`${baseUrl}/internal/drivers/${encodeURIComponent(driverUserId)}/online-state`, {
            method: "POST",
            headers: {
                "Authorization": `Bearer ${signInternalServiceToken()}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ is_online: Boolean(isOnline) }),
            signal: AbortSignal.timeout(3000)
        });
        if (!res.ok) {
            console.warn(`Location online sync failed (${res.status}) for driver ${driverUserId}`);
        }
    } catch (err) {
        console.warn(`Location online sync error for driver ${driverUserId}:`, err.message);
    }
}

module.exports = { syncDriverOnlineLocation };
