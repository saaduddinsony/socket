import type { CustomDomain, EdgeInfo } from '@/lib/api/self-hosted/custom-domains'

export type StepState = 'done' | 'waiting' | 'problem' | 'unknown'
export type Step = { state: StepState; text: string }

export type DomainSummary = {
  /** The one line that says where the domain stands */
  label: 'Working' | 'Waiting for DNS' | 'Waiting for the certificate' | 'Not reaching Socket' | 'Not checked yet'
  tone: 'success' | 'warning' | 'default'
  dns: Step
  reach: Step
  certificate: Step
}

const formatDay = (value: string) =>
  new Date(value).toLocaleDateString(undefined, { dateStyle: 'medium' })

/** What the page says about one domain, from what the server saw at the last check. */
export function summarize(domain: CustomDomain): DomainSummary {
  const { dns, edge } = domain
  if (!dns || !edge) {
    const idle: Step = { state: 'unknown', text: 'Not checked yet' }
    return { label: 'Not checked yet', tone: 'default', dns: idle, reach: idle, certificate: idle }
  }

  let dnsStep: Step
  if (dns.matches === true) {
    dnsStep = { state: 'done', text: `Points at this server (${dns.found.join(', ')})` }
  } else if (dns.found.length === 0) {
    dnsStep = {
      state: 'waiting',
      text: 'No record found yet. A new record can take from minutes to a day to be seen everywhere.',
    }
  } else if (dns.matches === false) {
    dnsStep = {
      state: edge.reaches ? 'done' : 'problem',
      text: edge.reaches
        ? `Points at ${dns.found.join(', ')}, which passes requests on to this server`
        : `Points at ${dns.found.join(', ')}, which is not this server (${dns.expected.join(', ')})`,
    }
  } else {
    dnsStep = {
      state: edge.reaches ? 'done' : 'unknown',
      text: `Points at ${dns.found.join(', ')}. This server does not know its own public address, so it cannot compare.`,
    }
  }

  const reachStep: Step = edge.reaches
    ? {
        state: 'done',
        text:
          edge.from === 'inside'
            ? 'Requests for the domain arrive at Socket (asked from inside the server, which cannot reach its own public address)'
            : 'Requests for the domain arrive at Socket',
      }
    : domain.active
      ? { state: 'problem', text: edge.problem ?? 'Requests for the domain do not arrive at Socket' }
      : { state: 'waiting', text: 'Checked once the DNS record points at this server' }

  let certificateStep: Step
  if (edge.certificate?.trusted) {
    certificateStep = {
      state: 'done',
      text: `Valid until ${formatDay(edge.certificate.validTo)}, issued by ${edge.certificate.issuer || 'an unnamed authority'}. It is renewed automatically.`,
    }
  } else if (edge.certificate) {
    certificateStep = {
      state: domain.active ? 'waiting' : 'unknown',
      text: `The domain answers with a certificate from ${edge.certificate.issuer || 'an unnamed authority'}. ${edge.certificate.problem ?? ''}`.trim(),
    }
  } else {
    certificateStep = {
      state: domain.active ? 'waiting' : 'unknown',
      text: domain.active
        ? 'None yet. It is asked for when the domain is first reached, which takes up to a minute.'
        : 'Asked for once the domain points at this server',
    }
  }

  let label: DomainSummary['label']
  let tone: DomainSummary['tone'] = 'warning'
  if (edge.reaches && edge.certificate?.trusted) {
    label = 'Working'
    tone = 'success'
  } else if (!domain.active) {
    label = 'Waiting for DNS'
  } else if (!edge.reaches) {
    label = 'Not reaching Socket'
  } else {
    label = 'Waiting for the certificate'
  }
  return { label, tone, dns: dnsStep, reach: reachStep, certificate: certificateStep }
}

/** Whether to offer "Use it anyway": DNS shows another address and nothing arrives here. */
export const canForce = (domain: CustomDomain) =>
  !domain.active && !!domain.dns && domain.dns.found.length > 0 && domain.dns.matches !== true

/** Whether looking again by itself makes sense: served, and the certificate is still coming. */
export const isSettling = (domain: CustomDomain) =>
  domain.active && !!domain.edge && !(domain.edge.reaches && domain.edge.certificate?.trusted)

export type EdgeNote = { type: 'default' | 'warning'; title: string; text: string }

/** Who serves the domains on this server, and what the operator has to do, if anything. */
export function edgeNote(edge: EdgeInfo | undefined, gatewayPort = '8000'): EdgeNote | null {
  if (!edge) return null
  if (edge.error) {
    return { type: 'warning', title: 'Custom domains cannot be served right now', text: edge.error }
  }
  if (edge.kind === 'traefik') {
    return {
      type: 'default',
      title: 'Certificates come from your deploy platform',
      text: `This server's proxy (${edge.proxy}) holds ports 80 and 443. Socket asks it to route each domain here and to get its certificate. Nothing has to be added in the platform.`,
    }
  }
  if (edge.kind === 'own') {
    return {
      type: 'default',
      title: 'Socket serves the domains itself',
      text: 'Socket answers on ports 80 and 443 of this server and gets a free certificate from Let’s Encrypt for each domain. Both ports must be open in the firewall.',
    }
  }
  if (edge.kind === 'platform' && edge.platform === 'openship') {
    return {
      type: 'warning',
      title: 'Add the domain in OpenShip too',
      text: `OpenShip holds ports 80 and 443 and gets the certificates. After adding a domain here, add the same domain to the socket service in OpenShip (port ${gatewayPort}). Socket routes it to this project as soon as it arrives.`,
    }
  }
  if (edge.kind === 'platform') {
    return {
      type: 'warning',
      title: 'Another program holds ports 80 and 443',
      text: `${edge.note ?? `A program on this server (${edge.proxy ?? 'not a container'}) uses the ports.`} Add each domain to that program, with its certificate, and let it pass requests on to port ${gatewayPort} of this server with the domain name unchanged. Socket routes them to this project as soon as they arrive.`,
    }
  }
  return null
}
