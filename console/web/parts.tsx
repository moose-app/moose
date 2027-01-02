import type { MouseEvent, ReactNode } from "react";

// What the pages share.

/** In the viewer's time zone, named. */
const time = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });
const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: "short" });
export function Time({ at }: { at: string | null }) {
  if (!at) return <span className="muted">—</span>;
  const date = new Date(at);
  return <time dateTime={at} title={at}>{`${time.format(date)} ${zone.formatToParts(date).find((p) => p.type === "timeZoneName")?.value ?? ""}`}</time>;
}

export const words = (s: string) => s.replaceAll("_", " ");

export function navigate(to: string, replace = false) {
  history[replace ? "replaceState" : "pushState"](null, "", to);
  dispatchEvent(new PopStateEvent("popstate"));
}

export function Link({ to, children, className }: { to: string; children: ReactNode; className?: string }) {
  const click = (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigate(to);
  };
  return (
    <a href={to} onClick={click} className={className}>
      {children}
    </a>
  );
}

/** Says when what the page shows may be old. */
export function Unavailable({ what, error, refused, readAt }: { what?: string; error?: string; refused?: boolean; readAt?: Date }) {
  if (!error) return null;
  if (refused)
    return (
      <div className="alert" role="alert">
        Moose will not show {what ?? "this"}: {error}.
      </div>
    );
  return (
    <div className="alert" role="alert">
      Cannot read {what && `${what} `}from Moose: {error}.{" "}
      {readAt ? (
        <>
          Shown as last read at <Time at={readAt.toISOString()} />.
        </>
      ) : (
        "Nothing to show yet."
      )}{" "}
      Trying again.
    </div>
  );
}
