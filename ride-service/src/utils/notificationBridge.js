const { signInternalServiceToken } = require("./jwt");
const { normalizeUuid } = require("./validation");

async function postInternalEvent(path, body, logLabel) {
    const baseUrl = String(process.env.LOCATION_SERVICE_URL || "").trim().replace(/\/+$/, "");
    if (!baseUrl) return;

    try {
        const res = await fetch(`${baseUrl}${path}`, {
            method: "POST",
            headers: {
                "Authorization": `Bearer ${signInternalServiceToken()}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(3000)
        });
        if (!res.ok) {
            console.warn(`Notification bridge failed (${res.status}) for ${logLabel}`);
        }
    } catch (err) {
        console.warn(`Notification bridge error for ${logLabel}:`, err.message);
    }
}

async function sendOfferEvent({ eventType, rideId, passengerUserId, driverUserId, payload }) {
    await postInternalEvent("/internal/events/ride-offer", {
        event_type: eventType,
        ride_id: normalizeUuid(rideId),
        passenger_user_id: normalizeUuid(passengerUserId),
        driver_user_id: normalizeUuid(driverUserId),
        payload
    }, `${eventType} on ride ${rideId}`);
}

function notifyOfferCreated({ rideId, passengerUserId, driverUserId, offer, isAutoAccepted, ride }) {
    void sendOfferEvent({
        eventType: "new_ride_offer",
        rideId,
        passengerUserId,
        driverUserId,
        payload: { offer, is_auto_accepted: isAutoAccepted }
    });

    if (isAutoAccepted && ride) {
        void sendOfferEvent({
            eventType: "ride_offer_accepted",
            rideId,
            passengerUserId,
            driverUserId,
            payload: { ride, accepted_offer: offer }
        });
    }
}

function notifyOfferAccepted({ rideId, passengerUserId, driverUserId, ride, acceptedOffer }) {
    void sendOfferEvent({
        eventType: "ride_offer_accepted",
        rideId,
        passengerUserId,
        driverUserId,
        payload: { ride, accepted_offer: acceptedOffer }
    });
}

function notifyRideLifecycle({ eventType, rideId, passengerUserId, driverUserId, payload }) {
    void postInternalEvent("/internal/events/ride-lifecycle", {
        event_type: eventType,
        ride_id: normalizeUuid(rideId),
        passenger_user_id: passengerUserId ? normalizeUuid(passengerUserId) : null,
        driver_user_id: driverUserId ? normalizeUuid(driverUserId) : null,
        payload
    }, `${eventType} on ride ${rideId}`);
}

async function fetchDriverLocation(driverId) {
    const baseUrl = String(process.env.LOCATION_SERVICE_URL || "").trim().replace(/\/+$/, "");
    if (!baseUrl || !driverId) return null;

    try {
        const res = await fetch(`${baseUrl}/internal/drivers/${normalizeUuid(driverId)}/location`, {
            method: "GET",
            headers: {
                "Authorization": `Bearer ${signInternalServiceToken()}`
            },
            signal: AbortSignal.timeout(2000)
        });
        if (!res.ok) return null;
        const body = await res.json().catch(() => null);
        return body?.data || null;
    } catch {
        return null;
    }
}

module.exports = {
    notifyOfferCreated,
    notifyOfferAccepted,
    notifyRideLifecycle,
    fetchDriverLocation
};
