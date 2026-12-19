import crypto from 'node:crypto';

/** Opaque identifiers for entities, block targets and jobs. Never raw numeric IDs. */
export function uniqueId(prefix: string, bytes = 5): string {
  return `${prefix}_${crypto.randomBytes(bytes).toString('base64url').replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 8)}`;
}
