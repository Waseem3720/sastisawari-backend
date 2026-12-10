-- Issue 3: Durable ride completion settlement state and retry scheduling in Ride DB
-- Safe & idempotent for staging/production execution.

CREATE TABLE IF NOT EXISTS ride_settlements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ride_id UUID UNIQUE NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
    order_id VARCHAR(20),
    driver_user_id UUID NOT NULL,
    passenger_user_id UUID,
    agreed_fare NUMERIC(10, 2) DEFAULT 0.00,
    status VARCHAR(30) NOT NULL DEFAULT 'pending',
    attempt_count INT NOT NULL DEFAULT 0,
    max_auto_attempts INT NOT NULL DEFAULT 2,
    failure_reason TEXT,
    last_error TEXT,
    subscription_used BOOLEAN NOT NULL DEFAULT FALSE,
    commission_charged NUMERIC(10, 2) NOT NULL DEFAULT 0.00,
    loyalty_awarded BOOLEAN NOT NULL DEFAULT FALSE,
    loyalty_points INT NOT NULL DEFAULT 0,
    next_retry_at TIMESTAMP WITH TIME ZONE,
    last_attempted_at TIMESTAMP WITH TIME ZONE,
    settled_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_ride_settlements_status_retry
    ON ride_settlements(status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_ride_settlements_driver
    ON ride_settlements(driver_user_id);
