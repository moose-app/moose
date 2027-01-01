-- A flow is asked for by its id. Apart from the column, whose lock also stops reads; built while no row has one.
CREATE INDEX reply_outbox_flow ON reply_outbox (flow_id) WHERE flow_id IS NOT NULL;
