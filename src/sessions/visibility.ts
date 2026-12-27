// Who may read a piece of session content, and where it may be quoted (docs/design/014 §5). Code decides both from the
// place itself, never from a model. When unsure, give a source `place` and a destination `public`.

export type Audience =
  /** Anyone, people outside the company included: a public repo. */
  | { kind: "public" }
  /** Everyone in the company: a public Slack channel, an internal project. */
  | { kind: "org" }
  /**
   * The members of one place only: a private channel, a DM, a private project. `place` names it, e.g.
   * `slack:{team}:{channel}`. `external`: people outside the company are members, as in a Slack Connect channel.
   */
  | { kind: "place"; place: string; external?: boolean };

/** Whether content from `source` may appear at `destination`, whose audience must not be wider. */
export function mayQuote(source: Audience, destination: Audience): boolean {
  if (source.kind === "public") return true;
  if (source.kind === "place") return destination.kind === "place" && destination.place === source.place;
  return destination.kind === "org" || (destination.kind === "place" && !destination.external);
}
