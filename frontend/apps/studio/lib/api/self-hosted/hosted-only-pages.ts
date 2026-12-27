/**
 * Pages that only make sense on the hosted Supabase platform: account sign-up and
 * password reset (self-hosted has one dashboard login), marketplace onboarding,
 * billing, usage and credits. On a self-hosted server they opened by address and then
 * hung on a loading state or showed another product's forms, so they lead home instead.
 */
const HOSTED_ONLY_PAGES: RegExp[] = [
  /^\/sign-up$/,
  /^\/forgot-password$/,
  /^\/forgot-password-mfa$/,
  /^\/reset-password$/,
  /^\/sign-in-mfa$/,
  /^\/sign-in-sso$/,
  /^\/sign-in-partner$/,
  /^\/aws-marketplace-onboarding$/,
  /^\/claim-project$/,
  /^\/redeem$/,
  /^\/support\/(new|link)$/,
  /^\/integrations\/vercel(\/|$)/,
  /^\/partners(\/|$)/,
  /^\/org\/[^/]+\/(billing|usage|credits)(\/|$)/,
  // The hosted platform's operator console and its private apps list. Here the first
  // asked for an operator allowlist that does not exist and the second loaded forever.
  /^\/admin(\/|$)/,
  // Scoped tokens and the CLI's browser login call platform routes that do not exist here.
  /^\/account\/tokens\/scoped$/,
  /^\/cli\/login$/,
  /^\/org\/[^/]+\/private-apps(\/|$)/,
];

export function isHostedOnlyPage(pathname: string): boolean {
  const normalized =
    pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return HOSTED_ONLY_PAGES.some((route) => route.test(normalized));
}
