-- A flow is asked for by its id. Apart from the column, whose lock also stops reads; built while no row has one.
CREATE INDEX inbox_events_flow ON inbox_events (flow_id) WHERE flow_id IS NOT NULL;
