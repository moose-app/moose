// Where routines keep their period records (lease, run.json, data, bundle, delivery results): an object store with
// conditional writes, S3 in production. Keys are relative to the store's root; routines use `jobs/` only.

export interface StoredObject {
  body: string;
  etag: string;
}

/** A conditional write or delete: at most one of the two. */
export interface Condition {
  /** Only if the current object has this etag. */
  ifMatch?: string;
  /** `*`: only if there is no object. */
  ifNoneMatch?: "*";
}

/**
 * A condition did not hold, as S3 answers it (docs: conditional writes and deletes):
 * - 412: the object exists (`ifNoneMatch`) or has another etag (`ifMatch`);
 * - 404: `ifMatch` on an object that does not exist;
 * - 409: a concurrent write or delete of the same key finished first.
 */
export class PreconditionError extends Error {
  constructor(
    readonly status: 404 | 409 | 412,
    readonly key: string,
  ) {
    super(`conditional request on ${key} failed: HTTP ${status}`);
    this.name = "PreconditionError";
  }
}

export interface ListResult {
  /** Object keys directly under the prefix (with a delimiter) or anywhere under it (without). */
  keys: string[];
  /** With a delimiter: each "directory" under the prefix, ending in the delimiter. */
  prefixes: string[];
}

export interface ArtifactStore {
  /** Undefined when there is no object. */
  get(key: string): Promise<StoredObject | undefined>;
  /** The raw bytes of the object (binary unchanged); undefined when there is no object. */
  getBytes(key: string): Promise<Uint8Array | undefined>;
  /**
   * Throws PreconditionError when `cond` does not hold. Returns the new etag. `body` may be bytes (peer images);
   * `opts.contentType` overrides the content type otherwise chosen from the key's extension.
   */
  put(key: string, body: string | Uint8Array, cond?: Condition, opts?: { contentType?: string }): Promise<{ etag: string }>;
  /** Without a condition, deleting a missing key is not an error. Throws PreconditionError when `cond` does not hold. */
  delete(key: string, cond?: Pick<Condition, "ifMatch">): Promise<void>;
  /** Every key (and, with `delimiter`, common prefix) under `prefix`, all pages. */
  list(prefix: string, opts?: { delimiter?: string }): Promise<ListResult>;
}
