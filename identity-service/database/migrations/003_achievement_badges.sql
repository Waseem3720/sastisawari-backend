-- Achievement & Performance Badges System (Admin configurable + permanent driver earned ledger)
-- Safe & idempotent for local, staging, and production execution.

CREATE TABLE IF NOT EXISTS achievement_badges (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    badge_type VARCHAR(20) NOT NULL CHECK (badge_type IN ('performance', 'achievement')),
    name VARCHAR(120) NOT NULL,
    icon VARCHAR(20) DEFAULT '🏆',
    image_url TEXT,
    perks TEXT NOT NULL,
    rides_target INT DEFAULT 0,
    rating_target NUMERIC(3, 2) DEFAULT 0.00,
    earnings_target NUMERIC(12, 2) DEFAULT 0.00,
    cancel_rate_max NUMERIC(5, 2) DEFAULT 0.00,
    category VARCHAR(30),
    threshold_value NUMERIC(12, 2) DEFAULT 0.00,
    is_active BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_achievement_badges_type ON achievement_badges(badge_type);
CREATE INDEX IF NOT EXISTS idx_achievement_badges_active ON achievement_badges(is_active);

CREATE TABLE IF NOT EXISTS driver_achievements (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    driver_profile_id UUID NOT NULL REFERENCES driver_profiles(id) ON DELETE CASCADE,
    badge_id UUID NOT NULL REFERENCES achievement_badges(id) ON DELETE CASCADE,
    earned_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT uq_driver_badge UNIQUE (driver_profile_id, badge_id)
);

CREATE INDEX IF NOT EXISTS idx_driver_achievements_driver ON driver_achievements(driver_profile_id);
CREATE INDEX IF NOT EXISTS idx_driver_achievements_badge ON driver_achievements(badge_id);
