-- A flow is asked for by its id. Apart from the column, whose lock also stops reads; built while no row has one.
CREATE INDEX runs_flow ON runs (flow_id) WHERE flow_id IS NOT NULL;
