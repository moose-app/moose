import { KeyTaken, type Sessions } from "../store/sessions.js";
import type { Tx } from "../store/index.js";

/**
 * The one session for keys that belong to the same matter, e.g. an alert firing and the thread it was posted in. Give
 * the most shared key first. New keys join the session of the first key that has one. A key already in another session
 * stays there and is returned in `conflicts`: only a person merges sessions.
 */
export async function attach(tx: Tx, sessions: Sessions, keys: [string, ...string[]]): Promise<{ sessionId: string; conflicts: string[] }> {
  let sessionId: string | undefined;
  for (const key of keys) if ((sessionId = await sessions.find(tx, key))) break;
  sessionId ??= (await sessions.resolve(tx, keys[0])).sessionId;
  const conflicts: string[] = [];
  for (const key of keys) {
    try {
      await sessions.bind(tx, sessionId, key);
    } catch (err) {
      if (!(err instanceof KeyTaken)) throw err;
      conflicts.push(key);
    }
  }
  return { sessionId, conflicts };
}
