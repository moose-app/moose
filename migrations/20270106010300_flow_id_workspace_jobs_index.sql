-- A flow is asked for by its id. Apart from the column, whose lock also stops reads; built while no row has one.
CREATE INDEX workspace_jobs_flow ON workspace_jobs (flow_id) WHERE flow_id IS NOT NULL;
