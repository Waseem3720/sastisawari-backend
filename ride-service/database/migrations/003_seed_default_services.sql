-- Phase: Admin Service Management — Seed default services cleanly with UUID primary keys
-- Preserves any existing service rows (matched by UUID or service_key/data.id) without overwriting admin configuration.

CREATE TABLE IF NOT EXISTS dashboard_resources (
    id UUID PRIMARY KEY,
    resource_type VARCHAR(80) NOT NULL,
    data JSONB NOT NULL,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_dashboard_resources_type
    ON dashboard_resources(resource_type);

CREATE INDEX IF NOT EXISTS idx_dashboard_resources_service_key
    ON dashboard_resources (LOWER(COALESCE(data->>'service_key', data->>'id', '')))
    WHERE resource_type = 'services';

WITH defaults(uuid_id, payload) AS (
    VALUES
        (
            '00000000-0000-4000-8000-000000000001'::uuid,
            '{
                "id": "svc-cab",
                "service_key": "svc-cab",
                "service_type": "cab",
                "title": "Cab / City Ride",
                "description": "On-demand intra-city rides across bikes, rickshaws, and cars with live fare bidding.",
                "bidStatus": true,
                "status": true,
                "rideTimeout": true,
                "timeout": 5,
                "categories": ["Bike", "Rikshaw", "Car", "Premium"],
                "zones": [
                    {
                        "id": "zone-default-cab",
                        "name": "Default City Zone",
                        "minDistance": 2,
                        "minFare": 150,
                        "extraKmRate": 35,
                        "holdCharge": 10,
                        "nightCharge": 50
                    }
                ]
            }'::jsonb
        ),
        (
            '00000000-0000-4000-8000-000000000002'::uuid,
            '{
                "id": "svc-city-to-city",
                "service_key": "svc-city-to-city",
                "service_type": "city_to_city",
                "title": "City to City (Intercity)",
                "description": "Scheduled and on-demand intercity travel with shared seat pools and corridor pricing.",
                "bidStatus": true,
                "status": true,
                "rideTimeout": true,
                "timeout": 15,
                "categories": ["Car", "Premium"],
                "zones": [
                    {
                        "id": "zone-default-city-to-city",
                        "name": "Default Intercity Corridor",
                        "minDistance": 50,
                        "minFare": 1500,
                        "extraKmRate": 30,
                        "holdCharge": null,
                        "nightCharge": null
                    }
                ]
            }'::jsonb
        ),
        (
            '00000000-0000-4000-8000-000000000003'::uuid,
            '{
                "id": "svc-rental",
                "service_key": "svc-rental",
                "service_type": "rental",
                "title": "Vehicle Rental",
                "description": "Hourly and multi-hour vehicle rentals with optional driver packages.",
                "bidStatus": false,
                "status": true,
                "rideTimeout": true,
                "timeout": 10,
                "categories": ["Rikshaw", "Car", "Premium"],
                "zones": [
                    {
                        "id": "zone-default-rental",
                        "name": "Default Rental Zone",
                        "minDistance": 20,
                        "minFare": 2000,
                        "extraKmRate": 40,
                        "holdCharge": null,
                        "nightCharge": null
                    }
                ]
            }'::jsonb
        ),
        (
            '00000000-0000-4000-8000-000000000004'::uuid,
            '{
                "id": "svc-parcel",
                "service_key": "svc-parcel",
                "service_type": "parcel",
                "title": "Parcel / Courier",
                "description": "Door-to-door intra-city parcel delivery with 4-digit handover PIN verification.",
                "bidStatus": true,
                "status": true,
                "rideTimeout": true,
                "timeout": 5,
                "categories": ["Bike", "Car"],
                "zones": [
                    {
                        "id": "zone-default-parcel",
                        "name": "Default Courier Zone",
                        "minDistance": 3,
                        "minFare": 120,
                        "extraKmRate": 25,
                        "holdCharge": null,
                        "nightCharge": null
                    }
                ]
            }'::jsonb
        ),
        (
            '00000000-0000-4000-8000-000000000005'::uuid,
            '{
                "id": "svc-freight",
                "service_key": "svc-freight",
                "service_type": "freight",
                "title": "Freight / Logistics",
                "description": "Mini-trucks, closed-body vans, and loaders for heavy cargo transport.",
                "bidStatus": true,
                "status": true,
                "rideTimeout": true,
                "timeout": 10,
                "categories": ["Closed Body Truck", "Rickshaw", "Small Truck", "Large Truck"],
                "freightFields": [
                    "Vehicle Category",
                    "Loaders Count",
                    "Cargo Description",
                    "Cargo Photo",
                    "Pickup Urgency",
                    "Closed Body Required"
                ],
                "zones": [
                    {
                        "id": "zone-default-freight",
                        "name": "Default Freight Zone",
                        "minDistance": 5,
                        "minFare": 1500,
                        "extraKmRate": 80,
                        "holdCharge": null,
                        "nightCharge": null
                    }
                ]
            }'::jsonb
        )
)
INSERT INTO dashboard_resources (id, resource_type, data)
SELECT d.uuid_id, 'services', d.payload
FROM defaults d
WHERE NOT EXISTS (
    SELECT 1
    FROM dashboard_resources existing
    WHERE existing.resource_type = 'services'
      AND (
          existing.id = d.uuid_id
          OR LOWER(COALESCE(existing.data->>'service_key', '')) = LOWER(d.payload->>'service_key')
          OR LOWER(COALESCE(existing.data->>'id', '')) = LOWER(d.payload->>'id')
          OR LOWER(COALESCE(existing.data->>'service_type', '')) = LOWER(d.payload->>'service_type')
      )
);
