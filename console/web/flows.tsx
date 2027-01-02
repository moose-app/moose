import type { FormEvent } from "react";
import { usePolled, type Flow, type Flows, type Step } from "./api.js";
import { Link, navigate, Time, Unavailable, words } from "./parts.js";

// Where a flow stands, in the words of `flow` in Slack (src/sessions/flow-command.ts). What may be shown is decided by the bot.

const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** A merge or pull request's link up to its number: sign-in drops a long address. */
const REQUEST = /^([^?#]+?\/-\/merge_requests\/\d+|[^?#]+?\/pull\/\d+)(?:[/?#].*)?$/;
/** The page of what someone searches for; an id has an address of its own. */
export const pathOf = (about: string) => (ID.test(about) ? `/flows/${about.toLowerCase()}` : about ? `/flows?${new URLSearchParams({ about: about.replace(REQUEST, "$1") })}` : "/flows");

const SAYS: Record<string, string> = {
  unclaimed: "due for 10 minutes, and nobody has taken it",
  lease_lost: "whoever had it is gone, and nobody has taken it over",
  dead: "given up",
  unknown: "its outcome is not known",
  failed: "not tried again",
};

function Waits({ waits: w }: { waits: NonNullable<Step["waits"]> }) {
  const until = w.until && (
    <>
      {" "}
      until <Time at={w.until} />
    </>
  );
  switch (w.for) {
    case "time":
      return until || null;
    case "people":
      return (
        <>
          for {w.people ?? "its approvers"}
          {until}
        </>
      );
    case "slot":
      return <>for a free slot{until}</>;
    case "turn":
      return <>for what is before it in its thread</>;
    case "ticket":
      return <>for its ticket</>;
    case "answer":
      return <>for the answer{until}</>;
    case "resume":
      return <>for a stop to be lifted</>;
    case "hold":
      return <>for its next try or the end of what holds it{until && <>, at most{until}</>}</>;
    case "outcome":
      return <>for an outcome</>;
    default:
      return (
        <>
          for {words(w.for)}
          {until}
        </>
      );
  }
}

function standing(f: Flow): string {
  const named =
    f.steps
      .filter((s) => s.status === f.status)
      .slice(-2)
      .map((s) => s.what)
      .join(" and ") || "a private step";
  return f.status === "stuck" ? `is stuck at ${named}` : f.status === "running" ? `is running: ${named}` : f.status === "waiting" ? `waits for ${named}` : "has ended";
}

function FlowView({ flow: f }: { flow: Flow }) {
  return (
    <section>
      <h2>
        {f.id === null ? (
          "Steps without a flow id"
        ) : (
          <>
            Flow <Link to={pathOf(f.id)}>{f.id}</Link>
          </>
        )}
      </h2>
      <p className={f.status === "stuck" ? "state failed long" : "long"}>{standing(f)}</p>
      {f.id === null && <p className="muted">Stored by an older version or outside an event, so what belongs together is not known.</p>}
      {f.noEvent && <p className="muted">No stored event has this id, as for a review of new commits.</p>}
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Step</th>
            <th>State</th>
            <th>Since</th>
            <th>Waits</th>
            <th>Error</th>
          </tr>
        </thead>
        <tbody>
          {f.steps.map((s, i) => (
            <tr key={i}>
              <td>{i + 1}</td>
              <td className="long">{s.what}</td>
              <td>
                {s.reason ? (
                  <>
                    <span className="state failed">stuck</span>, {words(s.state)} ({SAYS[s.reason] ?? words(s.reason)})
                  </>
                ) : (
                  words(s.state)
                )}
              </td>
              <td>
                <Time at={s.since} />
              </td>
              <td>{s.waits ? <Waits waits={s.waits} /> : "—"}</td>
              <td className="long">{s.error ? <code>{s.error}</code> : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {f.private.length > 0 && <p>A private step, or several: {f.private.join(", ")}</p>}
      {f.meets.length > 0 && (
        <p>
          Shares a ticket with flow{" "}
          {f.meets.map((id, i) => (
            <span key={id}>
              {i > 0 && ", "}
              <Link to={pathOf(id)}>{id}</Link>
            </span>
          ))}
        </p>
      )}
    </section>
  );
}

export function FlowList({ flows, more }: Flows) {
  if (!flows.length)
    return (
      <p>
        Moose knows of no flow for that. Either nothing of it is stored, or none of it is in a place whose content may be shown here. The answer is the same while Slack or the code host cannot be
        asked who may read it, so look again in a minute.
      </p>
    );
  return (
    <>
      {flows.map((f) => (
        <FlowView key={f.id} flow={f} />
      ))}
      {more && <p>There is more than Moose reads: only the newest are here.</p>}
    </>
  );
}

function Found({ about }: { about: string }) {
  const { data, error, refused, readAt } = usePolled<Flows>(`/api/v1/flows?about=${encodeURIComponent(about)}`);
  return (
    <>
      <Unavailable what="the flow" error={error} refused={refused} readAt={readAt} />
      {data ? <FlowList {...data} /> : !error && <p>Loading…</p>}
    </>
  );
}

export function FlowsPage({ about }: { about: string }) {
  const search = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    navigate(pathOf(String(new FormData(e.currentTarget).get("about")).trim()));
  };
  return (
    <>
      <form className="filters" onSubmit={search} key={about}>
        <input name="about" aria-label="Flow" placeholder="flow id, ticket key, or link of a merge request or a Slack thread" defaultValue={about} maxLength={2000} />
        <button type="submit">Show</button>
      </form>
      {about ? <Found about={about} /> : <p>A flow is everything that follows from one event: agents, tickets, jobs, approvals and replies.</p>}
    </>
  );
}
