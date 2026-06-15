CREATE TABLE IF NOT EXISTS tenant_data (
    id SERIAL PRIMARY KEY,
    tier VARCHAR(20) NOT NULL,
    payload JSONB NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

-- Seed initial data for free, pro, and enterprise tiers
INSERT INTO tenant_data (tier, payload) VALUES
('free', '{"message": "Welcome Free Tier User!", "allowed_features": ["basic_search"]}'::jsonb),
('free', '{"message": "Free tier has limited resource allowance.", "rate_limit": "100/min"}'::jsonb),
('pro', '{"message": "Welcome Pro Tier User!", "allowed_features": ["basic_search", "advanced_analytics"]}'::jsonb),
('pro', '{"message": "Pro tier has generous resource allowance.", "rate_limit": "1000/min"}'::jsonb),
('enterprise', '{"message": "Welcome Enterprise Tier User!", "allowed_features": ["all"]}'::jsonb),
('enterprise', '{"message": "Enterprise tier has unlimited resource allowance.", "rate_limit": "unlimited"}'::jsonb);
