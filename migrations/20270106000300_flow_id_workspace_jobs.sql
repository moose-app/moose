-- The first event of the flow this row belongs to (docs/design/034-platform-boundaries.md §4). Null: stored before, by an
-- older Pod, or while no event was handled. A review of new commits has a random id that no event has (docs/database.md).
ALTER TABLE workspace_jobs ADD COLUMN flow_id uuid;
