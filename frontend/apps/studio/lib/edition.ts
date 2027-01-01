/**
 * Socket also runs as a PHP application on shared hosting (editions/laravel). That edition uses this
 * same dashboard, built as plain files. What it cannot do, or does not do yet, is left out of its menus.
 */
export const IS_PHP_EDITION = process.env.NEXT_PUBLIC_SOCKET_EDITION === "php";

const LEFT_OUT = [
  /^\/project\/[^/]+\/(notebooks|branches\/pull-requests|compute|infrastructure)\b/,
  /^\/project\/[^/]+\/database\/(pipelines|mysql-connectors|backups\/(pitr|restore-to-new-project)|pooler|copies|postgres-version|replication|roles)\b/,
  /^\/project\/[^/]+\/auth\/(overview|performance)\b/,
  /^\/project\/[^/]+\/integrations\/(stripe_sync_engine|vercel|terraform|[a-z0-9_]+_wrapper)\b/,
  /^\/project\/[^/]+\/storage\/(analytics|vectors|s3)\b/,
  /^\/project\/[^/]+\/settings\/(compute-and-disk|infrastructure|integrations|log-drains|addons)\b/,
  /^\/project\/[^/]+\/observability\/(query-insights|query-performance|connections|database)\b/,
  /^\/org\/[^/]+\/(integrations|documents|servers|apps|private-apps|sso|billing|usage)\b/,
];

/** Whether a page belongs in the menus of this edition. */
export const isInEdition = (path?: string | null | false) =>
  !IS_PHP_EDITION || !path || !LEFT_OUT.some((page) => page.test(path));

/** Pictures of a document's pages, for a model that sees. */
export const HAS_PAGE_PICTURES = !IS_PHP_EDITION;

/** Tools of an agent that this edition does not have: a shared host has no box to run code in. */
export const isToolOfEdition = (name: string) => !IS_PHP_EDITION || name !== "code_execute";
