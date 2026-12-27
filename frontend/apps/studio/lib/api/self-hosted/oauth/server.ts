// "Sign in with Socket": the steps of a sign-in, from the request an app sends to the tokens
// it gets. The pages and API routes around this file only carry things in and out.
//
// The shape is OAuth 2.1 as MCP asks for it: the authorization code grant with PKCE (S256)
// for public clients, refresh tokens that rotate, and tokens that are bound to one MCP
// address, which here means to one project.

import crypto from "node:crypto";

import { safeEqual } from "../dashboard-auth";
import {
  getSocketProjectByRef,
  ProjectRemovedError,
  resolveProjectRef,
} from "../metadata";
import { hasOwnStack } from "../project-stack";
import { approvalStillStands, mayApprove, type Approver } from "./approver";
import {
  InvalidClientError,
  isLoopbackRedirect,
  isMetadataClientId,
  redirectMatches,
  REGISTERED_CLIENT_ID,
  resolveMetadataClient,
  type OAuthClient,
} from "./clients";
import {
  createConnectionWithCode,
  findConnectionByAccessToken,
  findRegisteredClient,
  issueTokens,
  redeemCode,
  redeemRefreshToken,
  revokeConnection,
  type ConnectionRow,
} from "./store";
import {
  parseResource,
  parseScopes,
  SCOPE_READ,
  SCOPE_WRITE,
  type Scope,
} from "./urls";

type Param = string | string[] | undefined;
const one = (value: Param) => (Array.isArray(value) ? value[0] : value);

/** A sign-in request that cannot go on. The message is written for the person at the screen. */
export class AuthorizeError extends Error {}

export type AuthorizeRequest = {
  client: OAuthClient;
  redirectUri: string;
  state: string | undefined;
  /** What the app asked for. What it gets is decided on the consent page. */
  scopes: Scope[];
  projectRef: string;
  projectName: string;
  resource: string;
  codeChallenge: string;
};

async function resolveClient(
  clientId: string | undefined,
): Promise<OAuthClient> {
  if (!clientId)
    throw new InvalidClientError("The app did not say which app it is");
  if (isMetadataClientId(clientId)) return resolveMetadataClient(clientId);
  if (REGISTERED_CLIENT_ID.test(clientId)) {
    const client = await findRegisteredClient(clientId);
    if (client) return client;
  }
  throw new InvalidClientError(
    "This server does not know the app. It may have registered long ago: remove it in the app and add it again.",
  );
}

/**
 * The project an MCP address leads to. Addresses carry the ID people see, which can change, so
 * a sign-in is bound to the internal ID behind it.
 */
async function findProject(
  id: string,
): Promise<{ ref: string; name: string } | null> {
  try {
    const ref = await resolveProjectRef(id);
    const project = await getSocketProjectByRef(ref);
    if (!project || !(ref === "default" || hasOwnStack(project))) return null;
    return { ref, name: project.name };
  } catch (error) {
    if (error instanceof ProjectRemovedError) return null;
    throw error;
  }
}

/**
 * Checks everything an app sent to start a sign-in. Nothing here is taken on trust, and
 * nothing is sent back to the app's address before that address itself has been checked.
 */
export async function readAuthorizeRequest(
  query: Record<string, Param>,
  origin: string,
): Promise<AuthorizeRequest> {
  let client: OAuthClient;
  try {
    client = await resolveClient(one(query.client_id));
  } catch (error) {
    if (error instanceof InvalidClientError)
      throw new AuthorizeError(error.message);
    throw error;
  }

  const redirectUri = one(query.redirect_uri);
  if (!redirectUri || !redirectMatches(client.redirectUris, redirectUri)) {
    throw new AuthorizeError(
      `${client.name} asked to be sent to an address it has not declared.`,
    );
  }
  if (one(query.response_type) !== "code") {
    throw new AuthorizeError(
      "The app asked for a kind of sign-in Socket does not offer.",
    );
  }
  const codeChallenge = one(query.code_challenge);
  if (
    !codeChallenge ||
    !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge) ||
    one(query.code_challenge_method) !== "S256"
  ) {
    throw new AuthorizeError(
      "The app did not protect this sign-in the way Socket requires (PKCE with S256).",
    );
  }
  const state = one(query.state);
  if (state !== undefined && state.length > 1000) {
    throw new AuthorizeError("The app sent more than Socket accepts.");
  }

  const target = parseResource(one(query.resource), origin);
  const project = target && (await findProject(target.ref));
  if (!target || !project) {
    throw new AuthorizeError(
      "The app asked for an address that is not a project on this server. Check the MCP address you gave it.",
    );
  }

  return {
    client,
    redirectUri,
    state,
    scopes: parseScopes(one(query.scope)),
    projectRef: project.ref,
    projectName: project.name,
    resource: target.resource,
    codeChallenge,
  };
}

function returnUrl(
  request: AuthorizeRequest,
  origin: string,
  params: Record<string, string>,
) {
  const url = new URL(request.redirectUri);
  for (const [name, value] of Object.entries(params))
    url.searchParams.set(name, value);
  if (request.state !== undefined) url.searchParams.set("state", request.state);
  // Tells the app which server answered, so an answer cannot be replayed at another one
  url.searchParams.set("iss", origin);
  return url.toString();
}

/** Where the person goes after saying no. The app learns only that. */
export const denialUrl = (request: AuthorizeRequest, origin: string) =>
  returnUrl(request, origin, { error: "access_denied" });

/**
 * Records that this person lets the app into the project, and returns where to send them:
 * back to the app, with a code that works once and for one minute.
 */
export async function approveAuthorizeRequest(
  request: AuthorizeRequest,
  origin: string,
  approver: Approver,
  { write }: { write: boolean },
): Promise<string> {
  // Writing is only ever given when the app asked for it and the person ticked it
  const mayWrite = write && request.scopes.includes(SCOPE_WRITE);
  if (!mayApprove(approver, request.projectRef, mayWrite)) {
    throw new AuthorizeError(
      "Your role in this project does not allow connecting this app.",
    );
  }
  const code = await createConnectionWithCode({
    client: request.client,
    redirectUri: request.redirectUri,
    projectRef: request.projectRef,
    scopes: mayWrite ? [SCOPE_READ, SCOPE_WRITE] : [SCOPE_READ],
    approver,
    codeChallenge: request.codeChallenge,
  });
  return returnUrl(request, origin, { code });
}

/** An answer of the token address that says no, in the words RFC 6749 gives apps. */
export class TokenError extends Error {
  constructor(
    public code:
      | "invalid_request"
      | "invalid_grant"
      | "invalid_client"
      | "unsupported_grant_type",
    message: string,
  ) {
    super(message);
  }
}

const DEAD =
  "The code or token is wrong, was used before, or has run out. Sign in again.";

export type TokenResponse = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
};

async function tokensFor(connection: ConnectionRow): Promise<TokenResponse> {
  const issued = await issueTokens(connection.id);
  return {
    access_token: issued.accessToken,
    token_type: "Bearer",
    expires_in: issued.expiresIn,
    refresh_token: issued.refreshToken,
    scope: connection.scopes.join(" "),
  };
}

const challengeOf = (verifier: string) =>
  crypto.createHash("sha256").update(verifier).digest("base64url");

async function checkBinding(
  connection: ConnectionRow,
  body: Record<string, Param>,
  origin: string,
): Promise<boolean> {
  if (one(body.client_id) !== connection.client_id) return false;
  // An app may repeat which address the token is for. It can only be the one it signed in for.
  const resource = one(body.resource);
  if (resource !== undefined && resource !== "") {
    const target = parseResource(resource, origin);
    if (
      !target ||
      (await resolveProjectRef(target.ref)) !== connection.project_ref
    )
      return false;
  }
  return approvalStillStands(connection.approver_stamp);
}

/** The token address: trades a code or a refresh token for a new pair of tokens. */
export async function exchangeToken(
  body: Record<string, Param>,
  origin: string,
): Promise<TokenResponse> {
  const grantType = one(body.grant_type);

  if (grantType === "authorization_code") {
    const code = one(body.code);
    const verifier = one(body.code_verifier);
    if (!code || !verifier || !one(body.client_id)) {
      throw new TokenError(
        "invalid_request",
        "code, code_verifier and client_id are required",
      );
    }
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
      throw new TokenError(
        "invalid_request",
        "code_verifier is not a PKCE verifier",
      );
    }
    const redeemed = await redeemCode(code);
    if (!redeemed) throw new TokenError("invalid_grant", DEAD);
    const { connection, codeChallenge } = redeemed;
    const redirectUri = one(body.redirect_uri);
    const good =
      safeEqual(challengeOf(verifier), codeChallenge) &&
      (await checkBinding(connection, body, origin)) &&
      (redirectUri === undefined || redirectUri === connection.redirect_uri);
    if (!good) {
      // The code is spent either way. Whoever sent it did not start this sign-in.
      await revokeConnection(connection.id);
      throw new TokenError("invalid_grant", DEAD);
    }
    return tokensFor(connection);
  }

  if (grantType === "refresh_token") {
    const refreshToken = one(body.refresh_token);
    if (!refreshToken || !one(body.client_id)) {
      throw new TokenError(
        "invalid_request",
        "refresh_token and client_id are required",
      );
    }
    const connection = await redeemRefreshToken(refreshToken);
    if (!connection) throw new TokenError("invalid_grant", DEAD);
    if (!(await checkBinding(connection, body, origin))) {
      await revokeConnection(connection.id);
      throw new TokenError("invalid_grant", DEAD);
    }
    return tokensFor(connection);
  }

  throw new TokenError(
    "unsupported_grant_type",
    "Only authorization_code and refresh_token are offered",
  );
}

/** What an MCP request that showed a token from a sign-in is allowed. */
export type ConnectionGrant = {
  connectionId: number | string;
  projectRef: string;
  mayWrite: boolean;
  clientName: string;
};

/** Checks a token an app got from signing in. Anything doubtful allows nothing. */
export async function verifyConnectionToken(
  token: string | null | undefined,
): Promise<ConnectionGrant | null> {
  if (!token) return null;
  const connection = await findConnectionByAccessToken(token);
  if (!connection || !approvalStillStands(connection.approver_stamp))
    return null;
  return {
    connectionId: connection.id,
    projectRef: connection.project_ref,
    mayWrite: connection.scopes.includes(SCOPE_WRITE),
    clientName: connection.client_name,
  };
}

/** For the consent page: what to warn about before someone approves. */
export function consentNotes(request: AuthorizeRequest) {
  return {
    /** The answer goes to a program on the person's own computer, which any program can pose as */
    returnsToThisComputer: isLoopbackRedirect(request.redirectUri),
    returnsTo: describeReturn(request.redirectUri),
  };
}

function describeReturn(uri: string): string {
  const url = new URL(uri);
  if (url.protocol === "https:" || url.protocol === "http:") return url.host;
  return `${url.protocol}//${url.host}`;
}
