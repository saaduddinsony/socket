import { describe, expect, it } from 'vitest'

import { AUTH_FIELDS } from '../auth-config.fields'
import { BundleError } from './bundle'
import { exportSignIn, planSignIn, type SignInConfig } from './bundle-auth'

const usual = Object.fromEntries(
  Object.entries(AUTH_FIELDS).map(([name, field]) => [name, field.default])
) as SignInConfig
const plan = (
  wanted: unknown,
  config: SignInConfig = {},
  mode: 'create' | 'replace' = 'create',
  has = (_schema: string, _name: string) => true
) => planSignIn(wanted, { config: { ...usual, ...config }, fields: AUTH_FIELDS, has }, mode)

describe('sign-in settings that leave', () => {
  it('hold no secret, whatever is set', () => {
    const everything = Object.fromEntries(
      Object.entries(AUTH_FIELDS).map(([name, field]) => [
        name,
        field.type === 'boolean'
          ? true
          : typeof field.default === 'number'
            ? 7
            : `value of ${name}`,
      ])
    ) as SignInConfig
    const names = Object.keys(exportSignIn(everything, AUTH_FIELDS))
    expect(names.length).toBeGreaterThan(80)
    expect(
      names.filter((name) =>
        /SECRET|PASS$|TOKEN$|_KEY$|^SMTP_(HOST|USER)|TEST_OTP|CAPTCHA/.test(name)
      )
    ).toEqual([])
    expect(names).toEqual(
      expect.arrayContaining(['SITE_URL', 'DISABLE_SIGNUP', 'EXTERNAL_GOOGLE_CLIENT_ID'])
    )
  })

  it('leave out what nobody set, and hooks that call an address', () => {
    const names = Object.keys(
      exportSignIn(
        {
          ...usual,
          HOOK_SEND_EMAIL_ENABLED: true,
          HOOK_SEND_EMAIL_URI: 'https://example.com/mail',
          HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: true,
          HOOK_CUSTOM_ACCESS_TOKEN_URI: 'pg-functions://postgres/public/claims',
        },
        AUTH_FIELDS
      )
    )
    expect(names).toContain('HOOK_CUSTOM_ACCESS_TOKEN_URI')
    expect(names.filter((name) => /SEND_EMAIL|EXTERNAL_GOOGLE|TEMPLATES/.test(name))).toEqual([])
  })
})

describe('sign-in settings that arrive', () => {
  it('are taken where nobody chose anything, and what somebody chose stays until it is replaced', () => {
    const wanted = {
      PASSWORD_MIN_LENGTH: 12,
      JWT_EXP: 900,
      MAILER_SUBJECTS_INVITE: 'Come in',
    }
    const first = plan(wanted, { JWT_EXP: 1800 })
    expect(first.write).toEqual({
      PASSWORD_MIN_LENGTH: 12,
      MAILER_SUBJECTS_INVITE: 'Come in',
    })
    expect(first.answer.kept).toEqual(['JWT_EXP'])
    expect(plan(wanted, { JWT_EXP: 1800 }, 'replace').write).toEqual(wanted)
  })

  it('never replace an address', () => {
    const wanted = {
      SITE_URL: 'https://other.example',
      URI_ALLOW_LIST: 'https://other.example/**',
    }
    const { write, answer } = plan(wanted, { SITE_URL: 'https://mine.example' }, 'replace')
    expect(write).toEqual({ URI_ALLOW_LIST: 'https://other.example/**' })
    expect(answer.kept).toEqual(['SITE_URL'])
    // One that only works on somebody's own computer is no use anywhere else
    const local = plan({ SITE_URL: 'http://localhost:3000' })
    expect([local.write, local.answer.left_out.map(({ name }) => name)]).toEqual([{}, ['SITE_URL']])
  })

  it('switch a service on only once its secret is there, and leave one that has its secret alone', () => {
    const wanted = {
      EXTERNAL_GITLAB_ENABLED: true,
      EXTERNAL_GITLAB_CLIENT_ID: 'theirs',
      EXTERNAL_GITLAB_URL: 'https://elsewhere.example',
    }
    const fresh = plan(wanted)
    expect(fresh.write).toEqual({
      EXTERNAL_GITLAB_CLIENT_ID: 'theirs',
      EXTERNAL_GITLAB_URL: 'https://elsewhere.example',
    })
    expect(fresh.answer.missing_secrets).toEqual(['EXTERNAL_GITLAB_SECRET'])
    // Else the secret of this install would be sent to the address in the folder
    for (const mode of ['create', 'replace'] as const) {
      const set = plan(
        wanted,
        { EXTERNAL_GITLAB_CLIENT_ID: 'mine', EXTERNAL_GITLAB_SECRET: 'hush' },
        mode
      )
      expect(set.write).toEqual({})
      expect(set.answer.kept).toHaveLength(3)
    }
  })

  it('refuse a secret, and name what does not travel', () => {
    expect(() => plan({ SMTP_PASS: 'hush' })).toThrow(BundleError)
    expect(() => plan({ EXTERNAL_GOOGLE_SECRET: 'hush' })).toThrow(/never holds a secret/)
    expect(() => plan([])).toThrow(BundleError)
    const { write, answer } = plan({
      SMTP_HOST: 'mail.example',
      SECURITY_CAPTCHA_ENABLED: true,
      NO_SUCH_SETTING: 1,
      JWT_EXP: 'soon',
      HOOK_SEND_SMS_ENABLED: true,
      HOOK_SEND_SMS_URI: 'https://example.com',
      EXTERNAL_PHONE_ENABLED: true,
      PASSKEY_ENABLED: true,
    })
    expect(write).toEqual({})
    expect(answer.left_out.map(({ name }) => name).sort()).toEqual([
      'EXTERNAL_PHONE_ENABLED',
      'HOOK_SEND_SMS_ENABLED',
      'HOOK_SEND_SMS_URI',
      'JWT_EXP',
      'NO_SUCH_SETTING',
      'PASSKEY_ENABLED',
      'SECURITY_CAPTCHA_ENABLED',
      'SMTP_HOST',
    ])
  })

  it('take a hook only with its function, and passkeys with the addresses they come with', () => {
    const hook = {
      HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: true,
      HOOK_CUSTOM_ACCESS_TOKEN_URI: 'pg-functions://postgres/app/claims',
    }
    expect(plan(hook).write).toEqual(hook)
    expect(plan(hook, {}, 'create', () => false).write).toEqual({})
    const passkeys = {
      PASSKEY_ENABLED: true,
      WEBAUTHN_RP_ID: 'example.com',
      WEBAUTHN_RP_DISPLAY_NAME: 'Example',
      WEBAUTHN_RP_ORIGINS: 'https://example.com',
    }
    expect(plan(passkeys).write).toEqual(passkeys)
  })
})
