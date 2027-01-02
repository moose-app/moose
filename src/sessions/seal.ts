import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { Json } from "../store/index.js";

// A run's messages exactly as they were sent may hold secrets (docs/design/033-session-log.md §2). They are stored for
// the time of the run only, but a backup of the database keeps them longer: so the database gets ciphertext, and never
// the key.

interface Sealed {
  v: 1;
  /** Nonce, tag and ciphertext, in base64. */
  sealed: string;
}

const NONCE = 12;
const TAG = 16;

export class Sealer {
  private key: Buffer;

  /** `secret`: of at least 32 characters, from the environment. */
  constructor(secret: string) {
    this.key = Buffer.from(hkdfSync("sha256", secret, "", "moose session_entries.replay", 32));
  }

  /** `of` names the entry: what is sealed for one cannot be opened as another's. */
  seal(value: Json, of: string): Json {
    const nonce = randomBytes(NONCE);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce, { authTagLength: TAG }).setAAD(Buffer.from(of));
    const text = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return { v: 1, sealed: Buffer.concat([nonce, cipher.getAuthTag(), text]).toString("base64") } satisfies Sealed;
  }

  /** Undefined when it was sealed with another key or for another entry, or is not sealed at all. */
  open(value: unknown, of: string): Json | undefined {
    const { v, sealed } = (value ?? {}) as Partial<Sealed>;
    if (v !== 1 || typeof sealed !== "string") return undefined;
    const all = Buffer.from(sealed, "base64");
    if (all.length < NONCE + TAG) return undefined;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, all.subarray(0, NONCE), { authTagLength: TAG })
        .setAAD(Buffer.from(of))
        .setAuthTag(all.subarray(NONCE, NONCE + TAG));
      return JSON.parse(decipher.update(all.subarray(NONCE + TAG), undefined, "utf8") + decipher.final("utf8")) as Json;
    } catch {
      return undefined;
    }
  }
}
