-- 0011_ai_budget.sql
--
-- Project-wide daily AI budget.
--
-- The per-IP limiters (`aiRateLimiter` 20/min, `apiRateLimiter` 120/min) are
-- in-process token buckets: every visitor, every instance and every deploy gets
-- a fresh allowance, while the provider quota is charged per *project*. A dozen
-- visitors asking one question each could therefore spend the day's free quota,
-- and the failure mode is a 429 for everyone until midnight Pacific.
--
-- One row per UTC day, incremented atomically before a provider call. Postgres,
-- not Redis: a counter in a cache that can be evicted is a counter that resets,
-- which is the exact failure this table exists to prevent, and the API already
-- cannot answer a question without this database.
--
-- The counters never decrease. A provider timeout, a malformed prompt or a
-- failed retry still counts, because the provider charged for it.

CREATE TABLE IF NOT EXISTS ai_budget_daily (
    day               DATE PRIMARY KEY,
    generation_count  INTEGER NOT NULL DEFAULT 0,
    embedding_count   INTEGER NOT NULL DEFAULT 0,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- A negative count would hand back budget that was never spent.
    CONSTRAINT ai_budget_daily_generation_check CHECK (generation_count >= 0),
    CONSTRAINT ai_budget_daily_embedding_check CHECK (embedding_count >= 0)
);

COMMENT ON TABLE ai_budget_daily IS
    'One row per UTC day: provider requests spent, per project. Charged before the call, never refunded.';
