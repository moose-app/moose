// Posts of Moose that carry somebody else's words: another team's agent's, brought after the run (docs/design/031 §4).
// Whoever reads the thread back must not take them for what Moose said, offered or asked.

export const RELAYED_EVENT = "moose_relayed";

/** Only for a post of the bot's own: any app can post this metadata. */
export const isRelayed = (m: { metadata?: { event_type?: string } }): boolean => m.metadata?.event_type === RELAYED_EVENT;
