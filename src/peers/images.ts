// Posts the images a peer attached to its answer into the Slack thread (docs/design/015-peer-agents.md §3.2).
// Every image is checked by its magic bytes before upload; any failure is one warning per image and the rest continue.

import type { Logger } from "pino";
import type { ArtifactStore } from "../artifacts/types.js";
import { redact } from "../integrations/redact.js";
import { displayName, sniffImage } from "../runs/images.js";
import type { Notifier, ReplyTarget } from "../task.js";
import type { PeerImage } from "./contract.js";

/** A peer-supplied file name made safe for Slack: redacted, no markup, restricted to [A-Za-z0-9._-], at most 80 chars. */
function safeName(name: string): string {
  const clean = redact(displayName(name)).text.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80);
  return clean || "image.png";
}

export async function postPeerImages(o: {
  images: PeerImage[];
  files: ArtifactStore | undefined;
  notifier: Notifier;
  target: ReplyTarget;
  log: Pick<Logger, "warn">;
}): Promise<number> {
  if (!o.images.length) return 0;
  const upload = o.notifier.upload;
  if (!upload) {
    o.log.warn({ count: o.images.length, channel: o.target.channel }, "peer images not posted: the notifier cannot upload files");
    return 0;
  }
  let posted = 0;
  for (const img of o.images) {
    try {
      if (!o.files) {
        o.log.warn({ key: img.key, name: img.name, what: "no store" }, "peer image not posted");
        continue;
      }
      const bytes = await o.files.getBytes(img.key);
      if (!bytes) {
        o.log.warn({ key: img.key, name: img.name, what: "missing" }, "peer image not posted");
        continue;
      }
      const got = sniffImage(Buffer.from(bytes));
      if (got !== "image/png" && got !== "image/jpeg") {
        o.log.warn({ key: img.key, name: img.name, current: got, what: "bad bytes" }, "peer image not posted");
        continue;
      }
      const name = safeName(img.name);
      await upload.call(o.notifier, o.target, { bytes, name, title: `${displayName(redact(img.displayName).text)}: ${name}` });
      posted++;
    } catch (err) {
      o.log.warn({ err, key: img.key, name: img.name }, "peer image not posted");
    }
  }
  return posted;
}
