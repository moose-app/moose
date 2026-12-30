/** A code host's API refusing or not answering. Names the status, never a response body. */
export class ForgeError extends Error {
  constructor(
    message: string,
    /** Undefined when the host did not answer. */
    public readonly status?: number,
    public readonly retryAfterSec?: number,
    private capped = false,
  ) {
    super(message);
  }

  /** Another attempt meets the same answer. Not 401: a token being rotated. */
  get permanent(): boolean {
    return this.capped || this.status === 400 || this.status === 403 || this.status === 413 || this.status === 422;
  }

  /** The host is rate limiting or not answering, so further calls now are wasted. */
  get unavailable(): boolean {
    return this.status === 429 || (this.status === undefined && !this.capped);
  }

  /** Read by the inbox worker. */
  get retryAfterMs(): number {
    return (this.retryAfterSec ?? 0) * 1000;
  }
}
