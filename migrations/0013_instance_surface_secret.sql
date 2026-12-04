-- Per-instance credential the published code-server/ttyd port requires; null until the next rebuild.
ALTER TABLE instances ADD COLUMN surface_secret TEXT;
