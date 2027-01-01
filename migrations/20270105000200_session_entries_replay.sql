-- A run's message exactly as it was sent, where that differs from `data`: not redacted, and with the provider's signed
-- thinking (docs/design/033-session-log.md §2). Only the run reads it, and it is cleared when the run ends.
ALTER TABLE session_entries ADD COLUMN replay json;
