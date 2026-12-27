// Adds the routes and keys of project stacks to the gateway's configuration.
// Pure functions: the text goes in, the text comes out.

import { assertProjectAlias, assertProjectRef, projectNames } from "./spec.mjs";

const REST_HEADERS = [
  "Accept",
  "Authorization",
  "Content-Type",
  "X-Requested-With",
  "apikey",
  "x-supabase-api-version",
  "x-client-info",
  "accept-profile",
  "content-profile",
  "prefer",
  "Range",
];
const STORAGE_HEADERS = [
  "Accept",
  "Authorization",
  "Content-Type",
  "X-Requested-With",
  "apikey",
  "x-supabase-api-version",
  "x-client-info",
  "x-upsert",
  "tus-resumable",
  "upload-length",
  "upload-metadata",
  "upload-offset",
  "upload-defer-length",
  "upload-concat",
  "x-source",
];
const STORAGE_EXPOSED = [
  "Content-Length",
  "Content-Range",
  "Location",
  "Tus-Resumable",
  "Tus-Version",
  "Tus-Extension",
  "Tus-Max-Size",
  "Upload-Offset",
  "Upload-Length",
  "Upload-Expires",
  "Upload-Metadata",
];

const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
const list = (indent, values) =>
  values.map((value) => `${indent}- ${quote(value)}`).join("\n");

function assertKey(name, value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._-]{16,}$/.test(value)) {
    throw new Error(`${name} is not a valid API key`);
  }
  return value;
}

function cors(origin, headers, exposed) {
  return `      - name: cors
        config:
          origins:
            - ${quote(origin)}
          methods:
${list("            ", ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])}
          headers:
${list("            ", headers)}
          exposed_headers:
${list("            ", exposed)}
          credentials: true
          max_age: 3600`;
}

function keyAuth(ref) {
  return `      - name: key-auth
        config:
          hide_credentials: true
      - name: acl
        config:
          hide_groups_header: true
          allow:
            - p_${ref}_admin
            - p_${ref}_anon`;
}

/** What a browser may do with a file it opens from Storage. Same as the default route in kong.yml. */
export const FILE_CONTENT_POLICY =
  "script-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'";

// Files are served from the same address as the dashboard, so a file that holds a
// script (an SVG or XML file can) must not run it in a browser that opens it
function fileHeaders() {
  return `      - name: pre-function
        config:
          header_filter:
            - |
              kong.response.set_header('Content-Security-Policy', [[${FILE_CONTENT_POLICY}]])
              kong.response.set_header('X-Content-Type-Options', 'nosniff')`;
}

/**
 * The plugin that slows password guessing, as the default Auth route has it in the
 * gateway's own configuration. Empty when that configuration is older.
 */
export function readSignInGuard(baseYaml) {
  const match =
    /^ *# socket-signin-guard:start\n([\s\S]*?)\n *# socket-signin-guard:end$/m.exec(
      baseYaml,
    );
  return match ? match[1] : "";
}

function service(ref, aliases, name, url, path, plugins) {
  // The project's own ID first, then the IDs people gave it: all lead to the same service.
  // A path that ends in a dollar sign is a pattern and must be quoted.
  const paths = [ref, ...aliases]
    .map((id) => `/projects/${id}${path}`)
    .map((full) => `          - ${path.endsWith("$") ? quote(full) : full}`)
    .join("\n");
  return `  - name: p-${ref}-${name}
    url: ${url}
    routes:
      - name: p-${ref}-${name}-route
        strip_path: true
        paths:
${paths}
    plugins:
${plugins.join("\n")}`;
}

/** Lets only the service key of the project through. */
function serviceKeyOnly(ref) {
  return `      - name: key-auth
        config:
          hide_credentials: true
      - name: acl
        config:
          hide_groups_header: true
          allow:
            - p_${ref}_admin`;
}

/** The cross-origin setting the default routes were started with. */
export function readCorsOrigin(baseYaml) {
  const match = /^\s+origins:\s*\n\s+-\s*['"]?([^'"\n]+)['"]?\s*$/m.exec(
    baseYaml,
  );
  return match ? match[1].trim() : "*";
}

/**
 * @param {string} baseYaml  the gateway's configuration as it was started
 * @param {{ref: string, anonKey: string, serviceKey: string, aliases?: string[]}[]} projects
 */
export function mergeKongConfig(baseYaml, projects) {
  if (!projects.length) return baseYaml;
  const origin = readCorsOrigin(baseYaml);
  const signInGuard = readSignInGuard(baseYaml);
  const consumers = [];
  const acls = [];
  const services = [];
  const seen = new Set();

  for (const project of projects) {
    const ref = assertProjectRef(project.ref);
    if (seen.has(ref)) throw new Error(`Project ${ref} is listed twice`);
    seen.add(ref);
    const aliases = [...new Set(project.aliases ?? [])].map(assertProjectAlias);
    for (const alias of aliases) {
      if (seen.has(alias))
        throw new Error(`The project ID ${alias} is listed twice`);
      seen.add(alias);
    }
    const names = projectNames(ref);
    consumers.push(
      `  - username: p_${ref}_anon\n    keyauth_credentials:\n      - key: ${assertKey("anonKey", project.anonKey)}`,
      `  - username: p_${ref}_service\n    keyauth_credentials:\n      - key: ${assertKey("serviceKey", project.serviceKey)}`,
    );
    acls.push(
      `  - consumer: p_${ref}_anon\n    group: p_${ref}_anon`,
      `  - consumer: p_${ref}_service\n    group: p_${ref}_admin`,
    );
    const restCors = cors(origin, REST_HEADERS, [
      "Content-Length",
      "Content-Range",
      "Content-Profile",
    ]);
    const authCors = cors(origin, REST_HEADERS, [
      "Content-Length",
      "Content-Range",
    ]);
    services.push(
      // Links in emails and sign-in with other providers arrive without an API key
      service(
        ref,
        aliases,
        "auth-verify",
        `http://${names.auth}:9999/verify`,
        "/auth/v1/verify",
        [authCors],
      ),
      service(
        ref,
        aliases,
        "auth-callback",
        `http://${names.auth}:9999/callback`,
        "/auth/v1/callback",
        [authCors],
      ),
      service(
        ref,
        aliases,
        "auth-authorize",
        `http://${names.auth}:9999/authorize`,
        "/auth/v1/authorize",
        [authCors],
      ),
      service(
        ref,
        aliases,
        "auth",
        `http://${names.auth}:9999`,
        "/auth/v1",
        [authCors, keyAuth(ref), signInGuard].filter(Boolean),
      ),
      // The list of every table, column and function: for the service key only
      service(
        ref,
        aliases,
        "rest-root",
        `http://${names.rest}:3000`,
        "/rest/v1/?$",
        [restCors, serviceKeyOnly(ref)],
      ),
      service(ref, aliases, "rest", `http://${names.rest}:3000`, "/rest/v1", [
        restCors,
        keyAuth(ref),
      ]),
      // Storage checks the token itself, as it does for the default project
      service(
        ref,
        aliases,
        "storage",
        `http://${names.storage}:5000`,
        "/storage/v1",
        [cors(origin, STORAGE_HEADERS, STORAGE_EXPOSED), fileHeaders()],
      ),
    );
  }

  let merged = baseYaml;
  for (const [key, items] of [
    ["consumers", consumers],
    ["acls", acls],
    ["services", services],
  ]) {
    const pattern = new RegExp(`^${key}:[ \\t]*$`, "m");
    if (!pattern.test(merged))
      throw new Error(`The gateway configuration has no "${key}:" section`);
    // A function, so that a dollar sign in the new text is not read as a replacement pattern
    merged = merged.replace(pattern, () => `${key}:\n${items.join("\n")}`);
  }
  return merged;
}
