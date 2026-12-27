/**
 * Socket also runs as a PHP application on shared hosting (editions/laravel). That edition uses this
 * same dashboard, built as plain files. What it cannot do, or does not do yet, is left out of its menus.
 */
export const IS_PHP_EDITION = process.env.NEXT_PUBLIC_SOCKET_EDITION === "php";

const LEFT_OUT = [
  /^\/project\/[^/]+\/(notebooks|agents|sources|knowledge-bases|workflows|orchestrations|runs|branches|merge|compute|infrastructure|issues)\b/,
  /^\/project\/[^/]+\/database\/(pipelines|mysql-connectors|backups\/(pitr|restore-to-new-project)|pooler|copies|postgres-version|replication|roles)\b/,
  /^\/project\/[^/]+\/auth\/(overview|passkeys|sso|oauth-apps|oauth-server|audit-logs|performance)\b/,
  /^\/project\/[^/]+\/realtime\/replay\b/,
  /^\/project\/[^/]+\/storage\/(analytics|vectors|s3)\b/,
  /^\/project\/[^/]+\/settings\/(compute-and-disk|infrastructure|agents|agents-tools|tools|sources|knowledge-indexing|knowledge-retrieval|copilot|llm-keys|webhooks|integrations|log-drains|addons)\b/,
  /^\/project\/[^/]+\/observability\/(query-insights|query-performance|connections|database)\b/,
  /^\/org\/[^/]+\/(webhooks|servers|apps|private-apps|sso|billing|usage)\b/,
];

/** Whether a page belongs in the menus of this edition. */
export const isInEdition = (path?: string | null | false) =>
  !IS_PHP_EDITION || !path || !LEFT_OUT.some((page) => page.test(path));
