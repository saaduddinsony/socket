/**
 * Auth settings that Studio can change on a self-hosted server, and how each one
 * becomes an environment variable of GoTrue (`GOTRUE_<key>` unless `env` says
 * otherwise). A key that is not listed here is refused, never silently dropped.
 *
 * Defaults are those of the GoTrue version pinned in docker-compose.yml.
 */
export type AuthField = { env?: string } & (
  | { type: 'boolean'; default: boolean }
  | { type: 'integer'; default: number; min?: number; max?: number }
  /** Hours, as a decimal. 0 means no limit. */
  | { type: 'hours'; default: 0 }
  | { type: 'seconds'; default: number }
  | { type: 'string'; default: string; oneOf?: readonly string[] }
  /** An SMS text. GoTrue parses it as a Go template and stops if it can't. */
  | { type: 'sms-template'; default: string }
  | { type: 'test-otps'; default: string }
  | { type: 'date'; default: string }
  /** The body of an email, which GoTrue downloads from Studio. */
  | { type: 'email-template'; default: string }
)

const boolean = (value = false): AuthField => ({
  type: 'boolean',
  default: value,
})
const integer = (value: number, min = 0, max = 2 ** 31 - 1): AuthField => ({
  type: 'integer',
  default: value,
  min,
  max,
})
const string = (value = '', oneOf?: readonly string[]): AuthField => ({
  type: 'string',
  default: value,
  oneOf,
})

export const OAUTH_PROVIDERS = [
  'APPLE',
  'AZURE',
  'BITBUCKET',
  'DISCORD',
  'FACEBOOK',
  'FIGMA',
  'GITHUB',
  'GITLAB',
  'GOOGLE',
  'KAKAO',
  'KEYCLOAK',
  'LINKEDIN_OIDC',
  'NOTION',
  'SLACK',
  'SLACK_OIDC',
  'SPOTIFY',
  'TWITCH',
  'TWITTER',
  'WORKOS',
  'X',
  'ZOOM',
] as const

const PROVIDERS_WITH_URL = ['AZURE', 'GITLAB', 'KEYCLOAK', 'WORKOS']

/** Providers whose client id field also takes the ids of mobile apps. */
export const PROVIDERS_WITH_ADDITIONAL_CLIENT_IDS = ['APPLE', 'GOOGLE'] as const

const code = (text: string) => `<p>${text}: {{ .Token }}</p>`

const EMAILS: Record<string, { subject: string; body: string }> = {
  INVITE: {
    subject: 'You have been invited',
    body: `<h2>You have been invited</h2>

<p>You have been invited to create a user on {{ .SiteURL }}. Follow this link to accept the invite:</p>
<p><a href="{{ .ConfirmationURL }}">Accept the invite</a></p>
${code('Alternatively, enter the code')}`,
  },
  CONFIRMATION: {
    subject: 'Confirm Your Email',
    body: `<h2>Confirm Your Email</h2>

<p>Follow this link to confirm your email:</p>
<p><a href="{{ .ConfirmationURL }}">Confirm your email address</a></p>
${code('Alternatively, enter the code')}`,
  },
  RECOVERY: {
    subject: 'Reset Your Password',
    body: `<h2>Reset password</h2>

<p>Follow this link to reset the password for your user:</p>
<p><a href="{{ .ConfirmationURL }}">Reset password</a></p>
${code('Alternatively, enter the code')}`,
  },
  MAGIC_LINK: {
    subject: 'Your Magic Link',
    body: `<h2>Magic Link</h2>

<p>Follow this link to login:</p>
<p><a href="{{ .ConfirmationURL }}">Log In</a></p>
${code('Alternatively, enter the code')}`,
  },
  EMAIL_CHANGE: {
    subject: 'Confirm Email Change',
    body: `<h2>Confirm email address change</h2>

<p>Follow this link to confirm the update of your email address from {{ .Email }} to {{ .NewEmail }}:</p>
<p><a href="{{ .ConfirmationURL }}">Change email address</a></p>
${code('Alternatively, enter the code')}`,
  },
  REAUTHENTICATION: {
    subject: 'Confirm reauthentication',
    body: `<h2>Confirm reauthentication</h2>

${code('Enter the code')}`,
  },
  PASSWORD_CHANGED_NOTIFICATION: {
    subject: 'Your password has been changed',
    body: `<h2>Your password has been changed</h2>

<p>This is a confirmation that the password for your account {{ .Email }} has just been changed.</p>
<p>If you did not make this change, please contact support.</p>`,
  },
  EMAIL_CHANGED_NOTIFICATION: {
    subject: 'Your email address has been changed',
    body: `<h2>Your email address has been changed</h2>

<p>The email address for your account has been changed from {{ .OldEmail }} to {{ .Email }}.</p>
<p>If you did not make this change, please contact support.</p>`,
  },
  PHONE_CHANGED_NOTIFICATION: {
    subject: 'Your phone number has been changed',
    body: `<h2>Your phone number has been changed</h2>

<p>The phone number for your account {{ .Email }} has been changed from {{ .OldPhone }} to {{ .Phone }}.</p>
<p>If you did not make this change, please contact support immediately.</p>`,
  },
  IDENTITY_LINKED_NOTIFICATION: {
    subject: 'A new identity has been linked',
    body: `<h2>A new identity has been linked</h2>

<p>A new identity ({{ .Provider }}) has been linked to your account {{ .Email }}.</p>
<p>If you did not make this change, please contact support immediately.</p>`,
  },
  IDENTITY_UNLINKED_NOTIFICATION: {
    subject: 'An identity has been unlinked',
    body: `<h2>An identity has been unlinked</h2>

<p>An identity ({{ .Provider }}) has been unlinked from your account {{ .Email }}.</p>
<p>If you did not make this change, please contact support immediately.</p>`,
  },
  MFA_FACTOR_ENROLLED_NOTIFICATION: {
    subject: 'A new MFA factor has been enrolled',
    body: `<h2>A new MFA factor has been enrolled</h2>

<p>A new factor ({{ .FactorType }}) has been enrolled for your account {{ .Email }}.</p>
<p>If you did not make this change, please contact support immediately.</p>`,
  },
  MFA_FACTOR_UNENROLLED_NOTIFICATION: {
    subject: 'An MFA factor has been unenrolled',
    body: `<h2>An MFA factor has been unenrolled</h2>

<p>A factor ({{ .FactorType }}) has been unenrolled for your account {{ .Email }}.</p>
<p>If you did not make this change, please contact support immediately.</p>`,
  },
}

const SMS_TEMPLATE = 'Your code is {{ .Code }}'

export const AUTH_FIELDS: Record<string, AuthField> = {
  SITE_URL: string(),
  URI_ALLOW_LIST: string(),
  DISABLE_SIGNUP: boolean(),
  JWT_EXP: integer(3600, 1, 604800),

  // Email and password
  EXTERNAL_EMAIL_ENABLED: boolean(true),
  MAILER_AUTOCONFIRM: boolean(),
  MAILER_ALLOW_UNVERIFIED_EMAIL_SIGN_INS: boolean(),
  MAILER_SECURE_EMAIL_CHANGE_ENABLED: boolean(true),
  MAILER_OTP_EXP: integer(86400, 1, 86400),
  MAILER_OTP_LENGTH: integer(6, 6, 10),
  PASSWORD_MIN_LENGTH: integer(6, 6, 72),
  PASSWORD_REQUIRED_CHARACTERS: string(),
  PASSWORD_HIBP_ENABLED: boolean(),
  PASSWORD_REQUIRE_REAUTHENTICATION: {
    type: 'boolean',
    default: false,
    env: 'SECURITY_UPDATE_PASSWORD_REQUIRE_REAUTHENTICATION',
  },
  SMTP_ADMIN_EMAIL: string(),
  SMTP_SENDER_NAME: string(),
  SMTP_HOST: string(),
  SMTP_PORT: integer(587, 1, 65535),
  SMTP_USER: string(),
  SMTP_PASS: string(),
  SMTP_MAX_FREQUENCY: { type: 'seconds', default: 60 },

  // Phone
  EXTERNAL_PHONE_ENABLED: boolean(),
  SMS_AUTOCONFIRM: boolean(),
  SMS_MAX_FREQUENCY: { type: 'seconds', default: 60 },
  SMS_OTP_EXP: integer(60, 1, 86400),
  SMS_OTP_LENGTH: integer(6, 6, 10),
  SMS_TEMPLATE: { type: 'sms-template', default: SMS_TEMPLATE },
  SMS_TEST_OTP: { type: 'test-otps', default: '' },
  SMS_TEST_OTP_VALID_UNTIL: { type: 'date', default: '' },
  SMS_PROVIDER: string('', ['', 'twilio', 'twilio_verify', 'messagebird', 'textlocal', 'vonage']),
  SMS_TWILIO_ACCOUNT_SID: string(),
  SMS_TWILIO_AUTH_TOKEN: string(),
  SMS_TWILIO_MESSAGE_SERVICE_SID: string(),
  SMS_TWILIO_CONTENT_SID: string(),
  SMS_TWILIO_VERIFY_ACCOUNT_SID: string(),
  SMS_TWILIO_VERIFY_AUTH_TOKEN: string(),
  SMS_TWILIO_VERIFY_MESSAGE_SERVICE_SID: string(),
  SMS_MESSAGEBIRD_ACCESS_KEY: string(),
  SMS_MESSAGEBIRD_ORIGINATOR: string(),
  SMS_TEXTLOCAL_API_KEY: string(),
  SMS_TEXTLOCAL_SENDER: string(),
  SMS_VONAGE_API_KEY: string(),
  SMS_VONAGE_API_SECRET: string(),
  SMS_VONAGE_FROM: string(),

  // Other ways to sign in
  EXTERNAL_ANONYMOUS_USERS_ENABLED: boolean(),
  EXTERNAL_WEB3_ETHEREUM_ENABLED: boolean(),
  EXTERNAL_WEB3_SOLANA_ENABLED: boolean(),
  EXTERNAL_GOOGLE_SKIP_NONCE_CHECK: boolean(),

  // Sessions and security
  SESSIONS_TIMEBOX: { type: 'hours', default: 0 },
  SESSIONS_INACTIVITY_TIMEOUT: { type: 'hours', default: 0 },
  SESSIONS_SINGLE_PER_USER: boolean(),
  REFRESH_TOKEN_ROTATION_ENABLED: {
    ...boolean(true),
    env: 'SECURITY_REFRESH_TOKEN_ROTATION_ENABLED',
  },
  SECURITY_REFRESH_TOKEN_REUSE_INTERVAL: integer(0),
  SECURITY_MANUAL_LINKING_ENABLED: boolean(),
  SECURITY_CAPTCHA_ENABLED: boolean(),
  SECURITY_CAPTCHA_PROVIDER: string('hcaptcha', ['hcaptcha', 'turnstile']),
  SECURITY_CAPTCHA_SECRET: string(),
  // Off: the Auth service also writes what users do into auth.audit_log_entries
  AUDIT_LOG_DISABLE_POSTGRES: boolean(),

  // Passkeys
  PASSKEY_ENABLED: boolean(),
  WEBAUTHN_RP_ID: string(),
  WEBAUTHN_RP_DISPLAY_NAME: string(),
  WEBAUTHN_RP_ORIGINS: string(),

  // Company SSO (SAML). The private key is made by Studio, see INTERNAL_AUTH_KEYS.
  SAML_ENABLED: boolean(),
  SAML_ALLOW_ENCRYPTED_ASSERTIONS: boolean(),
  SAML_EXTERNAL_URL: string(),
  SAML_PRIVATE_KEY: string(),

  // Sign-in providers added by their addresses, and this server as a provider for other apps
  CUSTOM_OAUTH_ENABLED: boolean(true),
  CUSTOM_OAUTH_MAX_PROVIDERS: integer(0),
  OAUTH_SERVER_ENABLED: boolean(),
  OAUTH_SERVER_ALLOW_DYNAMIC_REGISTRATION: boolean(),
  OAUTH_SERVER_AUTHORIZATION_PATH: string(),

  // Multi-factor
  MFA_MAX_ENROLLED_FACTORS: integer(10, 0, 30),
  MFA_TOTP_ENROLL_ENABLED: boolean(true),
  MFA_TOTP_VERIFY_ENABLED: boolean(true),
  MFA_PHONE_ENROLL_ENABLED: boolean(),
  MFA_PHONE_VERIFY_ENABLED: boolean(),
  MFA_PHONE_OTP_LENGTH: integer(6, 6, 30),
  MFA_PHONE_MAX_FREQUENCY: { type: 'seconds', default: 60 },
  MFA_PHONE_TEMPLATE: { type: 'sms-template', default: SMS_TEMPLATE },

  // Rate limits
  RATE_LIMIT_ANONYMOUS_USERS: integer(30),
  RATE_LIMIT_EMAIL_SENT: integer(30),
  RATE_LIMIT_SMS_SENT: integer(30),
  RATE_LIMIT_OTP: integer(30),
  RATE_LIMIT_TOKEN_REFRESH: integer(150),
  RATE_LIMIT_VERIFY: integer(30),
  RATE_LIMIT_WEB3: integer(30),
}

/** Moments at which Auth asks a database function or an HTTPS address what to do. */
export const AUTH_HOOKS = [
  'CUSTOM_ACCESS_TOKEN',
  'MFA_VERIFICATION_ATTEMPT',
  'PASSWORD_VERIFICATION_ATTEMPT',
  'SEND_SMS',
  'SEND_EMAIL',
  'BEFORE_USER_CREATED',
  'AFTER_USER_CREATED',
] as const

for (const hook of AUTH_HOOKS) {
  AUTH_FIELDS[`HOOK_${hook}_ENABLED`] = boolean()
  AUTH_FIELDS[`HOOK_${hook}_URI`] = string()
  AUTH_FIELDS[`HOOK_${hook}_SECRETS`] = string()
}

/** Settings Studio keeps for Auth that no request may read or write. */
export const INTERNAL_AUTH_KEYS = ['SAML_PRIVATE_KEY'] as const

for (const provider of OAUTH_PROVIDERS) {
  const prefix = `EXTERNAL_${provider}`
  AUTH_FIELDS[`${prefix}_ENABLED`] = boolean()
  AUTH_FIELDS[`${prefix}_CLIENT_ID`] = string()
  AUTH_FIELDS[`${prefix}_SECRET`] = string()
  AUTH_FIELDS[`${prefix}_EMAIL_OPTIONAL`] = boolean()
  if (PROVIDERS_WITH_URL.includes(provider)) AUTH_FIELDS[`${prefix}_URL`] = string()
}

for (const [name, { subject, body }] of Object.entries(EMAILS)) {
  AUTH_FIELDS[`MAILER_SUBJECTS_${name}`] = string(subject)
  AUTH_FIELDS[`MAILER_TEMPLATES_${name}_CONTENT`] = {
    type: 'email-template',
    default: body,
    env: `MAILER_TEMPLATES_${name}`,
  }
  if (name.endsWith('_NOTIFICATION')) {
    AUTH_FIELDS[`MAILER_NOTIFICATIONS_${name.replace('_NOTIFICATION', '_ENABLED')}`] = boolean()
  }
}
