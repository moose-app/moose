// Marks on posts of Moose for whoever reads the thread back: whose words they are, and whose data they hold.

/** Somebody else's words: another team's agent's, brought after the run (docs/design/031 §4). Not what Moose said, offered or asked. */
export const RELAYED_EVENT = "moose_relayed";
/** Data fetched as the asker (a route with `auth: requester`), or an answer given with it in view. It must not reach another team's agent. */
export const ASKER_EVENT = "moose_asker_data";

type Marked = { metadata?: { event_type?: string } };

/** Only for a post of the bot's own: any app can post this metadata. */
export const isRelayed = (m: Marked): boolean => m.metadata?.event_type === RELAYED_EVENT;
/** Whoever posted it: another app's mark only keeps other teams' agents out of the thread. */
export const holdsAskerData = (m: Marked): boolean => m.metadata?.event_type === ASKER_EVENT;
