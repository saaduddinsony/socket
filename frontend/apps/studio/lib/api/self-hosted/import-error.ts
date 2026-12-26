/**
 * A full Socket backup holds the Auth and Storage tables too. The import page loads a
 * file into the running database, where those already exist, so Postgres stops at the
 * first of them with a message that says nothing about what to do.
 */
const FULL_BACKUP_SIGNS = [
  /type "aal_level" already exists/,
  /schema "(auth|storage|realtime|_realtime|_socket_metadata)" already exists/,
  /relation "(auth|storage)\.[a-z_]+" already exists/,
];

export const FULL_BACKUP_MESSAGE =
  "This file is a full backup of a Socket server, with its users and storage records. " +
  "It cannot be loaded into a running database from this page. Nothing was changed. " +
  "To restore it, run ./restore-backup.sh <file> on the server.";

export function explainImportError(message: string): string {
  return FULL_BACKUP_SIGNS.some((sign) => sign.test(message))
    ? FULL_BACKUP_MESSAGE
    : message;
}
