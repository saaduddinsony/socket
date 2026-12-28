/**
 * Socket also runs as a PHP application on shared hosting (editions/laravel). That edition uses this
 * same dashboard, built as plain files. What it cannot do, or does not do yet, is left out of its menus.
 */
export const IS_PHP_EDITION = process.env.NEXT_PUBLIC_SOCKET_EDITION === "php";

const LEFT_OUT = [
  /^\/project\/[^/]+\/(notebooks|workflows|orchestrations|branches\/pull-requests|compute|infrastructure)\b/,
  /^\/project\/[^/]+\/database\/(pipelines|mysql-connectors|backups\/(pitr|restore-to-new-project)|pooler|copies|postgres-version|replication|roles)\b/,
  /^\/project\/[^/]+\/auth\/(overview|oauth-apps|oauth-server|third-party|audit-logs|performance)\b/,
  /^\/project\/[^/]+\/integrations\/(stripe_sync_engine|vercel|terraform|[a-z0-9_]+_wrapper)\b/,
  /^\/project\/[^/]+\/realtime\/replay\b/,
  /^\/project\/[^/]+\/storage\/(analytics|vectors|s3)\b/,
  /^\/project\/[^/]+\/settings\/(compute-and-disk|infrastructure|copilot|webhooks|integrations|log-drains|addons)\b/,
  /^\/project\/[^/]+\/observability\/(query-insights|query-performance|connections|database)\b/,
  /^\/account\/audit\b/,
  /^\/org\/[^/]+\/(webhooks|integrations|documents|servers|apps|private-apps|sso|billing|usage)\b/,
];

/** Whether a page belongs in the menus of this edition. */
export const isInEdition = (path?: string | null | false) =>
  !IS_PHP_EDITION || !path || !LEFT_OUT.some((page) => page.test(path));

/** Parts of the AI pages that this edition does not have yet. */
export const HAS_ORCHESTRATIONS = !IS_PHP_EDITION;

/** Rerankers, rewritten questions, page images for the model, and metadata that a model adds. */
export const HAS_KNOWLEDGE_EXTRAS = !IS_PHP_EDITION;

export const isIndexingOfEdition = (strategy: string) =>
  !IS_PHP_EDITION || strategy === "chunk_embed" || strategy === "full_document";

/** Tools of an agent that this edition does not have: a shared host has no box to run code in. */
export const isToolOfEdition = (name: string) => !IS_PHP_EDITION || name !== "code_execute";

/** Ways to sign in that this edition does not have yet, by the title they have in the list. */
const NO_SIGN_IN = ["Web3 Wallet"];

export const isSignInOfEdition = (title: string) => !IS_PHP_EDITION || !NO_SIGN_IN.includes(title);
