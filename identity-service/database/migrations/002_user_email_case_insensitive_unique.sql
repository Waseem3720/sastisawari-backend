-- Enforce case-insensitive email uniqueness for non-null emails.
-- Safe & idempotent for local, staging, and production execution.

UPDATE users
SET email = LOWER(BTRIM(email))
WHERE email IS NOT NULL
  AND BTRIM(email) <> ''
  AND email <> LOWER(BTRIM(email));

UPDATE users
SET email = NULL
WHERE email IS NOT NULL
  AND BTRIM(email) = '';

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_email_lower
    ON users (LOWER(email))
    WHERE email IS NOT NULL;
