// A custom domain the way Supabase's management API describes it, for the Supabase CLI
// (`supabase domains get`, `create`, `reverify`, `activate`, `delete`) and for Terraform.

import type { CustomDomainInfo } from '.'
import { serverHost } from './check'

const STATUS = {
  dns: '2_initiated',
  proxy: '2_initiated',
  certificate: '3_challenge_verified',
  ready: '4_origin_setup_completed',
  active: '5_services_reconfigured',
} as const

/** Returns null when the project has no domain. */
export function toSupabaseHostname({ domain, record }: CustomDomainInfo) {
  if (!domain) return null
  const works = domain.state === 'ready' || domain.state === 'active'
  return {
    status: STATUS[domain.state],
    custom_hostname: domain.hostname,
    data: {
      success: true,
      errors: [],
      messages: [],
      result: {
        id: domain.hostname,
        hostname: domain.hostname,
        ssl: {
          status: works ? 'active' : 'pending_validation',
          // Socket proves with the running server that the name is yours: no TXT records
          validation_records: [],
          validation_errors: domain.state === 'certificate' && domain.detail
            ? [{ message: domain.detail }]
            : [],
        },
        ownership_verification: { type: '', name: '', value: '' },
        custom_origin_server: record?.value ?? serverHost() ?? '',
        verification_errors: !works && domain.detail ? [domain.detail] : [],
        status: domain.state === 'active' ? 'active' : 'pending',
      },
    },
  }
}
