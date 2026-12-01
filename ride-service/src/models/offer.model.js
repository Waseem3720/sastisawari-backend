const db = require("../config/db");

const OfferModel = {
    async createOffer({ ride_id, driver_user_id, offered_fare, estimated_arrival_mins, offer_timeout_seconds }) {
        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            // Check if ride is still placed
            const rideRes = await client.query("SELECT * FROM rides WHERE id = $1 FOR UPDATE", [ride_id]);
            const ride = rideRes.rows[0];

            if (!ride) throw new Error("Ride not found");
            if (ride.status !== "placed") throw new Error("Ride is no longer accepting offers");

            const offerRes = await client.query(
                `INSERT INTO ride_offers (
                    ride_id, driver_user_id, offered_fare, estimated_arrival_mins, status, expires_at
                ) VALUES (
                    $1, $2, $3, $4, 'pending', CURRENT_TIMESTAMP + ($5 * INTERVAL '1 second')
                ) RETURNING *`,
                [ride_id, driver_user_id, offered_fare, estimated_arrival_mins, offer_timeout_seconds]
            );
            const offer = offerRes.rows[0];

            // Auto-Accept Evaluation (RIDE-6 & DREQ-4)
            let isAutoAccepted = false;
            if (ride.auto_accept_enabled && Number(offered_fare) <= Number(ride.passenger_proposed_fare)) {
                // Auto confirm trip instantly
                await client.query(
                    `UPDATE ride_offers SET status = 'accepted' WHERE id = $1`,
                    [offer.id]
                );
                await client.query(
                    `UPDATE ride_offers SET status = 'declined' WHERE ride_id = $1 AND id != $2`,
                    [ride_id, offer.id]
                );
                await client.query(
                    `UPDATE rides 
                     SET driver_user_id = $2, agreed_fare = $3, status = 'accepted', updated_at = CURRENT_TIMESTAMP
                     WHERE id = $1`,
                    [ride_id, driver_user_id, offered_fare]
                );
                isAutoAccepted = true;
                offer.status = "accepted";
            }

            await client.query("COMMIT");
            return { offer, isAutoAccepted };
        } catch (err) {
            await client.query("ROLLBACK");
            throw err;
        } finally {
            client.release();
        }
    },

    async getOffersForRide(rideId) {
        // Return non-expired offers
        const res = await db.query(
            `SELECT ro.*
             FROM ride_offers ro
             WHERE ro.ride_id = $1
               AND (ro.status = 'accepted' OR (ro.status = 'pending' AND ro.expires_at > CURRENT_TIMESTAMP))
             ORDER BY ro.created_at DESC`,
            [rideId]
        );
        return res.rows;
    },

    async acceptOffer(offerId, passengerUserId) {
        const client = await db.pool.connect();
        try {
            await client.query("BEGIN");

            const offerRes = await client.query("SELECT * FROM ride_offers WHERE id = $1 FOR UPDATE", [offerId]);
            const offer = offerRes.rows[0];

            if (!offer) throw new Error("Offer not found");
            if (offer.status !== "pending") throw new Error("Offer is no longer active");
            if (new Date(offer.expires_at) < new Date()) throw new Error("Offer has expired");

            const rideRes = await client.query("SELECT * FROM rides WHERE id = $1 FOR UPDATE", [offer.ride_id]);
            const ride = rideRes.rows[0];

            if (!ride) throw new Error("Ride not found");
            if (ride.passenger_user_id !== passengerUserId) throw new Error("Unauthorized passenger");
            if (ride.status !== "placed") throw new Error("Ride is already assigned or cancelled");

            // 1. Accept chosen offer
            await client.query("UPDATE ride_offers SET status = 'accepted' WHERE id = $1", [offerId]);

            // 2. Decline all remaining competing offers
            await client.query("UPDATE ride_offers SET status = 'declined' WHERE ride_id = $1 AND id != $2", [ride.id, offerId]);

            // 3. Assign ride to driver
            const updatedRideRes = await client.query(
                `UPDATE rides 
                 SET driver_user_id = $2, agreed_fare = $3, status = 'accepted', updated_at = CURRENT_TIMESTAMP 
                 WHERE id = $1 
                 RETURNING *`,
                [ride.id, offer.driver_user_id, offer.offered_fare]
            );

            await client.query("COMMIT");
            return {
                ride: updatedRideRes.rows[0],
                accepted_offer: offer
            };
        } catch (err) {
            await client.query("ROLLBACK");
            throw err;
        } finally {
            client.release();
        }
    },

    async declineOffer(offerId, passengerUserId) {
        const res = await db.query(
            `UPDATE ride_offers 
             SET status = 'declined' 
             WHERE id = $1 AND status = 'pending'
             RETURNING *`,
            [offerId]
        );
        return res.rows[0] || null;
    },

    async withdrawOffer(offerId, driverUserId) {
        const res = await db.query(
            `UPDATE ride_offers 
             SET status = 'withdrawn' 
             WHERE id = $1 AND driver_user_id = $2 AND status = 'pending'
             RETURNING *`,
            [offerId, driverUserId]
        );
        return res.rows[0] || null;
    }
};

module.exports = OfferModel;
