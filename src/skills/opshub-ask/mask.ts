// Free-text fields from OpsHub (titles, descriptions) can carry customer contact details the asker must not
// see echoed back into a shared channel; every rendered free-text field goes through here.
import { redact } from "../../integrations/redact.js";

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
// E.164 numbers and mainland-China mobile numbers (unprefixed 1[3-9]xxxxxxxxx).
const PHONE_E164 = /\+\d{6,15}\b/g;
const PHONE_CN = /\b1[3-9]\d{9}\b/g;

/**
 * Mask contact details (emails, phone numbers) then apply the general redactor (tokens, keys). Order matters:
 * emails first so the redactor's URL-credential rule cannot leave a half-masked address behind.
 */
export function maskContacts(text: string): string {
  let out = text.replace(EMAIL, "[email]").replace(PHONE_E164, "[phone]").replace(PHONE_CN, "[phone]");
  out = redact(out).text;
  return out;
}
