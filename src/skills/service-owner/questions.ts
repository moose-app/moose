// The fixed questions of service-owner: its built-in triggers, which also say which service was asked about.

// Words and ticket ids about the thread or its work: "who owns this", "PR 归谁", "ABC-12 归谁".
const NOT_SERVICE = /^(?:this|that|it|these|those|bug|pr|mr|issue|ticket|task|alert|incident|today|tonight|now|weekend|[a-z]{2,10}-\d+|\d+)$/;
// Named, so that a group in a configured trigger is not taken for a service.
const SERVICE = "`?(?<askedService>[a-z0-9][a-z0-9._-]{0,99})`?";

/** Regex sources over the whole request (see `trigger` in src/router/routes.ts); the one group is the service. */
export const OWNER_QUESTIONS: string[] = [
  `who(?: owns|(?:['’]s| is) (?:the owner of|responsible for|on[- ]?call for)) (?:the )?${SERVICE}(?: service)?`,
  `${SERVICE} ?(?:服务)? ?(?:归谁(?:管|负责)?|(?:是|由)?谁(?:在)?负责的?|的?(?:负责人| ?owner| ?on-?call) ?是谁)？?`,
  `谁(?:在)?负责 ?${SERVICE} ?(?:服务)?？?`,
];

const QUESTIONS = OWNER_QUESTIONS.map((q) => new RegExp(`^\\s*(?:${q})[\\s.!?]*$`, "i"));

/** The word one of the fixed questions names, lowercase; undefined when the text is not one of them. */
export function ownerSubject(text: string): string | undefined {
  for (const q of QUESTIONS) {
    const word = q.exec(text)?.[1];
    if (word && bare(word)) return bare(word);
  }
  return undefined;
}

const bare = (word: string) => word.toLowerCase().replace(/[._-]+$/, "");

/**
 * Whether a trigger's match takes the request without the router: only when it is certain, for a listed service or
 * a `quoted` word that is no stopword, number or ticket id. "who owns the follow-up?" is the router's to judge. A configured trigger has no `askedService` group.
 */
export function claimsMatch(match: RegExpExecArray, listed: (name: string) => boolean): boolean {
  const word = match.groups?.askedService && bare(match.groups.askedService);
  return !word || listed(word) || (!NOT_SERVICE.test(word) && match.input.toLowerCase().includes(`\`${word}\``));
}

/** Once the skill is chosen: the word a fixed question asks about, listed or not; none for "this", "today" and the like. */
export function askedService(text: string, listed: (name: string) => boolean): string | undefined {
  const word = ownerSubject(text);
  return word && (listed(word) || !NOT_SERVICE.test(word)) ? word : undefined;
}
