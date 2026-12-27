/**
 * Socket also runs as a PHP application on shared hosting (editions/laravel). That edition uses this
 * same dashboard, built as plain files. What it cannot do, or does not do yet, is left out of its menus.
 */
export const IS_PHP_EDITION = process.env.NEXT_PUBLIC_SOCKET_EDITION === "php";

const LEFT_OUT = [
  /^\/project\/[^/]+\/(notebooks|agents|sources|knowledge-bases|workflows|orchestrations|runs|branches|merge|compute|infrastructure|issues)\b/,
  /^\/project\/[^/]+\/database\/(pipelines|queues|mysql-connectors|backups|pooler|copies|postgres-version|replication|roles)\b/,
  /^\/project\/[^/]+\/auth\/(overview|passkeys|sso|oauth-apps|oauth-server|third-party|audit-logs|performance)\b/,
  /^\/project\/[^/]+\/integrations\/(queues|graphiql|stripe_sync_engine|vercel|terraform|[a-z0-9_]+_wrapper)\b/,
  /^\/project\/[^/]+\/realtime\/replay\b/,
  /^\/project\/[^/]+\/storage\/(analytics|vectors|s3)\b/,
  /^\/project\/[^/]+\/settings\/(compute-and-disk|infrastructure|agents|agents-tools|tools|sources|knowledge-indexing|knowledge-retrieval|copilot|llm-keys|webhooks|integrations|log-drains|addons)\b/,
  /^\/project\/[^/]+\/observability\/(query-insights|query-performance|connections|database)\b/,
  /^\/account\/(tokens|audit)\b/,
  /^\/org\/[^/]+\/(webhooks|integrations|documents|audit|servers|apps|private-apps|sso|billing|usage)\b/,
];

/** Whether a page belongs in the menus of this edition. */
export const isInEdition = (path?: string | null | false) =>
  !IS_PHP_EDITION || !path || !LEFT_OUT.some((page) => page.test(path));

/** Ways to sign in that this edition does not have yet, by the title they have in the list. */
const NO_SIGN_IN = ["Phone", "SAML 2.0", "Web3 Wallet"];

export const isSignInOfEdition = (title: string) => !IS_PHP_EDITION || !NO_SIGN_IN.includes(title);
