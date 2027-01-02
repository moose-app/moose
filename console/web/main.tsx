import { useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { noteFailure, request, STATES, usePolled, type Item, type Runners, type Schedules, type Task } from "./api.js";
import { FlowsPage } from "./flows.js";
import { Link, navigate, Time, Unavailable, words } from "./parts.js";

interface Me {
  email: string;
  notes: boolean;
  traceUrl: string | null;
}

const PAGE = 50;

/** Code's next step for a task that waits names the time in UTC: the viewer's zone is shown instead. */
const NextStep = ({ task }: { task: Task }) =>
  !task.nextStep ? (
    "—"
  ) : task.nextStep.by === "code" && task.nextCheckAt ? (
    <>
      Moose checks again at <Time at={task.nextCheckAt} />
    </>
  ) : (
    task.nextStep.text
  );

function useLocation() {
  const read = () => location.pathname + location.search;
  const [at, setAt] = useState(read);
  useEffect(() => {
    const moved = () => setAt(read());
    addEventListener("popstate", moved);
    return () => removeEventListener("popstate", moved);
  }, []);
  return new URL(at, location.origin);
}

function Tasks({ query, me }: { query: URLSearchParams; me: Me }) {
  const offset = Math.max(0, Number(query.get("offset")) || 0);
  const params = new URLSearchParams();
  const states = query.getAll("state").filter((s) => (STATES as readonly string[]).includes(s));
  for (const s of states) params.append("state", s);
  for (const name of ["owner", "team", "source"]) {
    const value = query.get(name);
    if (value) params.set(name, value);
  }
  const filtered = params.toString();
  params.set("limit", String(PAGE + 1));
  if (offset) params.set("offset", String(offset));
  const { data, error, readAt } = usePolled<{ tasks: Task[] }>(`/api/v1/tasks?${params}`);
  const tasks = data?.tasks.slice(0, PAGE);

  const to = (change: (q: URLSearchParams) => void) => {
    const next = new URLSearchParams(filtered);
    change(next);
    return `/${next.size ? `?${next}` : ""}`;
  };
  /** The text boxes as they are now, so that a tick does not throw away what was typed. */
  const typed = (element: HTMLFormElement, q: URLSearchParams) => {
    const form = new FormData(element);
    for (const name of ["owner", "team", "source"]) {
      const value = String(form.get(name) ?? "").trim();
      if (value) q.set(name, value);
      else q.delete(name);
    }
  };
  const apply = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    navigate(to((q) => typed(form, q)));
  };
  const toggle = (state: string, on: boolean, form: HTMLFormElement) =>
    navigate(
      to((q) => {
        typed(form, q);
        q.delete("state");
        for (const s of STATES) if (s === state ? on : states.includes(s)) q.append("state", s);
      }),
    );

  return (
    <>
      <form className="filters" onSubmit={apply} key={filtered}>
        <fieldset aria-label="State">
          {STATES.map((s) => (
            <label key={s}>
              <input type="checkbox" name="state" value={s} checked={states.includes(s)} onChange={(e) => toggle(s, e.target.checked, e.target.form!)} /> {words(s)}
            </label>
          ))}
        </fieldset>
        {(["team", "owner", "source"] as const).map((name) => (
          <input key={name} name={name} aria-label={name} placeholder={name} defaultValue={query.get(name) ?? ""} list={`seen-${name}`} />
        ))}
        {(["team", "owner", "source"] as const).map((name) => (
          <datalist key={name} id={`seen-${name}`}>
            {[...new Set(tasks?.map((t) => t[name]).filter((v): v is string => !!v))].map((v) => (
              <option key={v} value={v} />
            ))}
          </datalist>
        ))}
        <button type="submit">Filter</button>
        {me.email && <Link to={to((q) => q.set("owner", me.email))}>My tasks</Link>}
        {me.email && <span className="muted">(tasks owned by your email)</span>}
        {filtered && <Link to="/">Clear</Link>}
      </form>
      <Unavailable error={error} readAt={readAt} />
      {!tasks ? (
        !error && <p>Loading…</p>
      ) : tasks.length === 0 ? (
        <p>No tasks match.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Task</th>
              <th>State</th>
              <th>Owner</th>
              <th>Team</th>
              <th>Source</th>
              <th>Next step</th>
              <th>Changed</th>
            </tr>
          </thead>
          <tbody>
            {tasks.map((t) => (
              <tr key={t.id} data-task={t.id}>
                <td>
                  <Link to={`/tasks/${t.id}`}>{t.title}</Link>
                </td>
                <td className={`state ${t.state}`}>{words(t.state)}</td>
                <td>{t.owner ?? "—"}</td>
                <td>{t.team ?? "—"}</td>
                <td>{t.source}</td>
                <td>
                  <NextStep task={t} />
                </td>
                <td>
                  <Time at={t.updatedAt} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p>
        {offset > 0 && <Link to={to((q) => offset > PAGE && q.set("offset", String(offset - PAGE)))}>Previous page</Link>}{" "}
        {data && data.tasks.length > PAGE && <Link to={to((q) => q.set("offset", String(offset + PAGE)))}>Next page</Link>}
      </p>
    </>
  );
}

/** Where a session key leads: its Slack thread, and that conversation's trace when one is configured. */
function Key({ value, traceUrl }: { value: string; traceUrl: string | null }) {
  const slack = /^slack:([A-Z0-9]+):([A-Z0-9]+):(\d+\.\d+)$/.exec(value);
  if (!slack)
    return (
      <li>
        <code>{value}</code>
      </li>
    );
  const [, , channel, ts] = slack;
  return (
    <li>
      <code>{value}</code>{" "}
      <a href={`https://slack.com/archives/${channel}/p${ts!.replace(".", "")}`} target="_blank" rel="noreferrer">
        Slack thread
      </a>
      {traceUrl && (
        <>
          {" "}
          <a href={traceUrl.replaceAll("{conversation}", encodeURIComponent(`${channel}:${ts}`))} target="_blank" rel="noreferrer">
            Trace
          </a>
        </>
      )}
    </li>
  );
}

const show = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value, null, 2));

/** One record. Code writes them all: conclusions, evidence and what tools and jobs did, never a model's reasoning. */
function Record({ item }: { item: Item }) {
  switch (item.type) {
    case "change":
      return (
        <>
          {words(item.action)} by {item.actor}
          {item.after != null && <pre>{show(item.after)}</pre>}
        </>
      );
    case "entry":
      return (
        <>
          {words(item.kind)}
          {item.restricted ? <span className="muted"> — hidden: not everyone may read its source</span> : <pre>{show(item.body)}</pre>}
        </>
      );
    case "job":
      return (
        <>
          {item.kind} job {words(item.state)}, attempt {item.attempts}
          {item.runner && ` on ${item.runner}`}
        </>
      );
    case "event":
      return (
        <>
          {words(item.kind)} from {item.source}: {words(item.state)}
        </>
      );
    case "reply":
      return (
        <>
          {item.platform} reply {words(item.state)}
          {item.reason && `: ${item.reason}`}
          {item.url?.startsWith("https://") && (
            <>
              {" "}
              <a href={item.url} target="_blank" rel="noreferrer">
                open
              </a>
            </>
          )}
        </>
      );
    case "timer":
      return (
        <>
          check {words(item.state)}, due <Time at={item.dueAt} />
        </>
      );
  }
}

/** The draft is kept for this tab: a session that ends while it is written takes the page to the SSO and back. */
function NoteForm({ id, email, reload }: { id: string; email: string; reload: () => void }) {
  const draft = `note:${email}:${id}`;
  const [note, setNote] = useState(() => sessionStorage.getItem(draft) ?? "");
  const write = (text: string) => {
    setNote(text);
    if (text) sessionStorage.setItem(draft, text);
    else sessionStorage.removeItem(draft);
  };
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSending(true);
    setError(undefined);
    try {
      await request(`/api/v1/tasks/${id}/notes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ note }) });
      write("");
    } catch (err) {
      setError(noteFailure(err));
    } finally {
      // Either way the record says what happened.
      reload();
      setSending(false);
    }
  };
  return (
    <form onSubmit={submit}>
      <h3>Add a note</h3>
      {error && (
        <div className="alert" role="alert">
          {error}
        </div>
      )}
      <textarea aria-label="Note" value={note} maxLength={4000} rows={3} onChange={(e) => write(e.target.value)} />
      <div>
        <button type="submit" disabled={sending || !note.trim()}>
          Add note
        </button>
      </div>
    </form>
  );
}

function Detail({ id, me }: { id: string; me: Me }) {
  const task = usePolled<Task>(`/api/v1/tasks/${id}`);
  const timeline = usePolled<{ items: Item[] }>(`/api/v1/tasks/${id}/timeline`);
  const t = task.data;
  return (
    <>
      <Unavailable what="the task" error={task.error} refused={task.refused} readAt={task.readAt} />
      {/* A task that cannot be read has no record to say anything about. */}
      {t && <Unavailable what="the record" error={timeline.error} refused={timeline.refused} readAt={timeline.readAt} />}
      {!t ? (
        !task.error && <p>Loading…</p>
      ) : (
        <>
          <h2>{t.title}</h2>
          <table>
            <tbody>
              <tr>
                <th>State</th>
                <td className={`state ${t.state}`} data-testid="state">
                  {words(t.state)}
                </td>
              </tr>
              <tr>
                <th>Owner</th>
                <td>{t.owner ?? "—"}</td>
              </tr>
              <tr>
                <th>Team</th>
                <td>{t.team ?? "—"}</td>
              </tr>
              <tr>
                <th>Source</th>
                <td>{t.source}</td>
              </tr>
              <tr>
                <th>Next step</th>
                <td>
                  <NextStep task={t} />
                  {t.nextStep && <span className="muted"> ({t.nextStep.by})</span>}
                </td>
              </tr>
              {t.suggestedNextStep && (
                <tr>
                  <th>Suggested</th>
                  <td>{t.suggestedNextStep}</td>
                </tr>
              )}
              {t.nextCheckAt && (
                <tr>
                  <th>Next check</th>
                  <td>
                    <Time at={t.nextCheckAt} />
                  </td>
                </tr>
              )}
              <tr>
                <th>Created</th>
                <td>
                  <Time at={t.createdAt} />
                </td>
              </tr>
              <tr>
                <th>Changed</th>
                <td>
                  <Time at={t.updatedAt} />
                </td>
              </tr>
            </tbody>
          </table>
          <ul>
            {t.keys?.map((k) => (
              <Key key={k} value={k} traceUrl={me.traceUrl} />
            ))}
          </ul>
          {me.notes && <NoteForm id={id} email={me.email} reload={() => (task.reload(), timeline.reload())} />}
          <h3>Record</h3>
          {!timeline.data ? (
            <p className="muted">The record has not been read.</p>
          ) : (
            <table>
              <tbody>
                {timeline.data.items.map((item, i) => (
                  <tr key={i}>
                    <td>
                      <Time at={item.at} />
                    </td>
                    <td>{item.type}</td>
                    <td>
                      <Record item={item} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </>
  );
}

function SchedulesPage() {
  const { data, error, readAt } = usePolled<Schedules>("/api/v1/schedules");
  return (
    <>
      <Unavailable error={error} readAt={readAt} />
      <h2>Routines</h2>
      {data &&
        (data.routines.length === 0 ? (
          <p>No routines.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Next run</th>
                <th>Schedule</th>
                <th>Owner</th>
                <th>Delivers to</th>
              </tr>
            </thead>
            <tbody>
              {data.routines.map((r) => (
                <tr key={r.name}>
                  <td>{r.name}</td>
                  <td>{r.enabled ? <Time at={r.nextRunAt} /> : <span className="muted">disabled</span>}</td>
                  <td>
                    <code>{r.schedule}</code> {r.timeZone}
                  </td>
                  <td>{r.owner}</td>
                  <td>{r.targets.join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
      <h2>One-off checks</h2>
      {data &&
        (data.timers.length === 0 ? (
          <p>None pending.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Due</th>
                <th>Task</th>
              </tr>
            </thead>
            <tbody>
              {data.timers.map((t) => (
                <tr key={t.id}>
                  <td>
                    <Time at={t.dueAt} />
                  </td>
                  <td>{t.taskId ? <Link to={`/tasks/${t.taskId}`}>{t.title}</Link> : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
    </>
  );
}

function RunnersPage() {
  const { data, error, readAt } = usePolled<Runners>("/api/v1/runners");
  return (
    <>
      <Unavailable error={error} readAt={readAt} />
      <h2>Runners</h2>
      {data &&
        (data.runners.length === 0 ? (
          <p>No runners are configured.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Status</th>
                <th>Kinds</th>
                <th>Last seen</th>
                <th>Running</th>
              </tr>
            </thead>
            <tbody>
              {data.runners.map((r) => (
                <tr key={r.name} data-runner={r.name}>
                  <td>{r.name}</td>
                  <td>{r.online ? "online" : <span className="state failed">offline</span>}</td>
                  <td>{r.kinds.join(", ")}</td>
                  <td>
                    <Time at={r.lastSeenAt} />
                  </td>
                  <td>{r.running.map((j) => `${j.kind} ${j.jobId}`).join(", ") || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
      <h2>Queues</h2>
      {data && (
        <table>
          <thead>
            <tr>
              <th>Kind</th>
              <th>Queued</th>
              <th>Oldest since</th>
            </tr>
          </thead>
          <tbody>
            {data.queues.map((q) => (
              <tr key={q.kind} data-queue={q.kind}>
                <td>{q.kind}</td>
                <td>{q.queued}</td>
                <td>
                  <Time at={q.oldestQueuedAt} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function App() {
  const url = useLocation();
  const [me, setMe] = useState<Me>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (me) return;
    let timer: ReturnType<typeof setTimeout>;
    const read = () => request<Me>("/api/me").then(setMe, (err: Error) => (setError(err.message), (timer = setTimeout(read, 3000))));
    void read();
    return () => clearTimeout(timer);
  }, [me]);
  if (!me)
    return (
      <main>
        <Unavailable error={error} />
      </main>
    );

  const id = /^\/tasks\/([^/]+)$/.exec(url.pathname)?.[1];
  const flow = /^\/flows(?:\/([^/]+))?$/.exec(url.pathname);
  const tab = (to: string, label: string) => (
    <Link to={to} className={url.pathname === to ? "current" : undefined}>
      {label}
    </Link>
  );
  return (
    <>
      <header>
        <strong>Moose</strong>
        <nav>
          {tab("/", "Tasks")} · {tab("/flows", "Flows")} · {tab("/schedules", "Schedules")} · {tab("/runners", "Runners")}
        </nav>
        <span className="who">{me.email || "no sign-in (port-forward)"}</span>
        {me.email && (
          <form method="post" action="/auth/logout">
            <button type="submit">Sign out</button>
          </form>
        )}
      </header>
      <main>
        {id ? (
          <Detail key={id} id={id} me={me} />
        ) : flow ? (
          <FlowsPage about={flow[1] ?? url.searchParams.get("about") ?? ""} />
        ) : url.pathname === "/schedules" ? (
          <SchedulesPage />
        ) : url.pathname === "/runners" ? (
          <RunnersPage />
        ) : (
          <Tasks query={url.searchParams} me={me} />
        )}
      </main>
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
