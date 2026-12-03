const { signInternalServiceToken } = require("./jwt");

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STAFF_ROLES = new Set(["admin", "dispatcher", "support", "manager"]);

function normalizeUuid(value) {
    return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isValidUuid(value) {
    return UUID_REGEX.test(normalizeUuid(value));
}

function createHttpError(message, statusCode) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

async function fetchInternalContext(path, fallbackMsg, envKey = "RIDE_SERVICE_URL") {
    const baseUrl = String(process.env[envKey] || "").trim().replace(/\/+$/, "");
    if (!baseUrl) {
        throw createHttpError(`${envKey} lookup service is not configured`, 503);
    }

    let response;
    try {
        response = await fetch(`${baseUrl}${path}`, {
            method: "GET",
            headers: {
                "Authorization": `Bearer ${signInternalServiceToken()}`
            },
            signal: AbortSignal.timeout(3000)
        });
    } catch {
        throw createHttpError(`Unable to verify context with ${envKey}`, 503);
    }

    const body = await response.json().catch(() => null);
    if (!response.ok) {
        throw createHttpError(
            body?.message || fallbackMsg,
            response.status === 404 || response.status === 400 ? response.status : 503
        );
    }

    return body.data;
}

async function fetchSosDispatchContext(userId) {
    const normalizedUserId = normalizeUuid(userId);
    if (!isValidUuid(normalizedUserId)) {
        throw createHttpError("Valid user ID UUID is required", 400);
    }
    return fetchInternalContext(
        `/internal/users/${normalizedUserId}/sos-dispatch-context`,
        "Failed to retrieve SOS dispatch context",
        "IDENTITY_SERVICE_URL"
    );
}

async function fetchMapConfig() {
    return fetchInternalContext(
        "/internal/settings/map",
        "Failed to retrieve Map provider settings",
        "IDENTITY_SERVICE_URL"
    );
}

async function fetchRideContext(rideId) {
    const normalizedRideId = normalizeUuid(rideId);
    if (!isValidUuid(normalizedRideId)) {
        throw createHttpError("Valid ride ID UUID is required", 400);
    }
    return fetchInternalContext(`/internal/rides/${normalizedRideId}/context`, "Failed to retrieve ride context");
}

async function fetchSupportTicketContext(ticketId) {
    const normalizedTicketId = normalizeUuid(ticketId);
    if (!isValidUuid(normalizedTicketId)) {
        throw createHttpError("Valid support ticket ID UUID is required", 400);
    }
    return fetchInternalContext(
        `/internal/support-tickets/${normalizedTicketId}/context`,
        "Failed to retrieve support ticket context"
    );
}

function assertRideParticipant(context, userId) {
    const normalizedUser = normalizeUuid(userId);
    const ride = context?.ride;
    if (!ride) {
        throw createHttpError("Ride not found", 404);
    }
    const isPassenger = normalizeUuid(ride.passenger_user_id) === normalizedUser;
    const isDriver = Boolean(ride.driver_user_id) && normalizeUuid(ride.driver_user_id) === normalizedUser;
    if (!isPassenger && !isDriver) {
        throw createHttpError("Only the ride passenger or assigned driver is authorized", 403);
    }
    return { isPassenger, isDriver, ride };
}

async function assertChatParticipant({ roomType, referenceId, user = null, admin = null }) {
    if (!["ride_chat", "support_chat"].includes(roomType)) {
        throw createHttpError("Invalid room_type", 400);
    }
    const normalizedRef = normalizeUuid(referenceId);
    if (!isValidUuid(normalizedRef)) {
        throw createHttpError("Valid referenceId UUID is required", 400);
    }

    if (roomType === "ride_chat") {
        const context = await fetchRideContext(normalizedRef);
        if (admin) {
            return { isPassenger: false, isDriver: false, isAdmin: true, ride: context.ride };
        }
        if (!user) {
            throw createHttpError("Authentication required", 401);
        }
        return assertRideParticipant(context, user.id);
    }

    // support_chat: allow ticket owner, assigned agent, or authorized staff/admin
    const { ticket } = await fetchSupportTicketContext(normalizedRef);
    if (admin) {
        return { isTicketOwner: false, isAdmin: true, ticket };
    }
    if (!user) {
        throw createHttpError("Authentication required", 401);
    }
    const userId = normalizeUuid(user.id);
    const isTicketOwner = normalizeUuid(ticket.user_id) === userId;
    const isAssignedAgent = Boolean(ticket.assigned_agent_id) && normalizeUuid(ticket.assigned_agent_id) === userId;
    const isStaff = STAFF_ROLES.has(user.primary_role);
    if (!isTicketOwner && !isAssignedAgent && !isStaff) {
        throw createHttpError("You are not authorized to access this support chat room", 403);
    }
    return { isTicketOwner, isAssignedAgent, isStaff, ticket };
}

module.exports = {
    normalizeUuid,
    isValidUuid,
    createHttpError,
    fetchRideContext,
    fetchSupportTicketContext,
    fetchSosDispatchContext,
    fetchMapConfig,
    assertRideParticipant,
    assertChatParticipant
};
