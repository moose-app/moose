// The fixed questions of service-owner: its built-in triggers, which also say which service was asked about.

// Words and ticket ids about the thread or its work: "who owns this", "PR 归谁", "ABC-12 归谁".
const NOT_SERVICE = /^(?:this|that|it|these|those|bug|pr|mr|issue|ticket|task|alert|incident|[a-z]{2,10}-\d+|\d+)$/;
const SERVICE = "`?([a-z0-9][a-z0-9._-]{0,99})`?";

/** Regex sources over the whole request (see `trigger` in src/router/routes.ts); the one group is the service. */
export const OWNER_QUESTIONS: string[] = [
  `who(?: owns|(?:['’]s| is) (?:the owner of|responsible for|on[- ]?call for)) (?:the )?${SERVICE}(?: service)?`,
  `${SERVICE} ?(?:服务)? ?(?:归谁(?:管|负责)?|(?:是|由)?谁(?:在)?负责的?|的?(?:负责人| ?owner| ?on-?call) ?是谁)？?`,
  `谁(?:在)?负责 ?${SERVICE} ?(?:服务)?？?`,
];

const QUESTIONS = OWNER_QUESTIONS.map((q) => new RegExp(`^\\s*(?:${q})[\\s.!?]*$`, "i"));

/** The service one of the fixed questions names, lowercase; undefined when the text is not one of them. */
export function ownerSubject(text: string): string | undefined {
  for (const q of QUESTIONS) {
    const name = q.exec(text)?.[1]?.toLowerCase().replace(/[._-]+$/, "");
    if (name) return name;
  }
  return undefined;
}

/**
 * Whether the word a fixed question captured is a service: a listed one, or one written as a name ("ledger-api",
 * "`ledger`"), whose gap is worth answering. Plain words ("outage", "today") are left to the router.
 */
export const namesService = (word: string, text: string, listed: (name: string) => boolean): boolean =>
  listed(word) || (!NOT_SERVICE.test(word) && (/[-_]/.test(word) || text.toLowerCase().includes(`\`${word}\``)));
