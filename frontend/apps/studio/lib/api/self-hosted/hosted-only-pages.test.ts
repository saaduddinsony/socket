import { describe, expect, it } from "vitest";

import { isHostedOnlyPage } from "./hosted-only-pages";

describe("isHostedOnlyPage", () => {
  it.each([
    "/sign-up",
    "/sign-up/",
    "/forgot-password",
    "/reset-password",
    "/sign-in-sso",
    "/aws-marketplace-onboarding",
    "/claim-project",
    "/redeem",
    "/support/new",
    "/integrations/vercel/install",
    "/org/default-org-slug/billing",
    "/org/default-org-slug/usage",
    "/org/default-org-slug/credits/top-up",
    "/org/default-org-slug/private-apps",
    "/admin",
    "/admin/users/42",
    "/account/tokens/scoped",
    "/cli/login",
  ])("sends %s home", (pathname) => {
    expect(isHostedOnlyPage(pathname)).toBe(true);
  });

  it.each([
    "/",
    "/sign-in",
    "/join",
    "/project/default",
    "/project/default/auth/users",
    "/org/default-org-slug/team",
    "/org/default-org-slug/general",
    "/org/billing",
    "/api/platform/organizations/default-org-slug/billing",
    "/sign-up-later",
    "/administrator",
    "/account/tokens",
    "/org/default-org-slug/apps",
  ])("leaves %s alone", (pathname) => {
    expect(isHostedOnlyPage(pathname)).toBe(false);
  });
});
