import { describe, expect, it } from 'vitest'

import { canForce, edgeNote, isSettling, summarize } from './CustomDomains.utils'
import type { CustomDomain } from '@/lib/api/self-hosted/custom-domains'

const domain = (over: Partial<CustomDomain> = {}): CustomDomain => ({
  id: '1',
  domain: 'api.example.com',
  active: false,
  forced: false,
  records: [],
  checkedAt: '2026-12-27T00:00:00.000Z',
  dns: { found: [], cname: null, expected: ['203.0.113.10'], matches: false },
  edge: { reaches: false, problem: 'HTTPS: the connection was refused.', certificate: null, from: 'outside' },
  createdAt: '2026-12-27T00:00:00.000Z',
  ...over,
})
const trusted = { trusted: true, issuer: "Let's Encrypt", validTo: '2027-03-27T00:00:00.000Z', names: ['api.example.com'], problem: null }

describe('summarize', () => {
  it('says nothing was checked for a new domain', () => {
    expect(summarize(domain({ dns: null, edge: null })).label).toBe('Not checked yet')
  })

  it('waits for DNS while no record is found', () => {
    const summary = summarize(domain())
    expect(summary.label).toBe('Waiting for DNS')
    expect(summary.dns.state).toBe('waiting')
    expect(summary.reach.state).toBe('waiting')
  })

  it('names the wrong address the record points at', () => {
    const wrong = domain({ dns: { found: ['198.51.100.7'], cname: null, expected: ['203.0.113.10'], matches: false } })
    expect(summarize(wrong).dns).toMatchObject({ state: 'problem' })
    expect(summarize(wrong).dns.text).toContain('198.51.100.7')
    expect(canForce(wrong)).toBe(true)
    expect(canForce(domain())).toBe(false)
  })

  it('waits for the certificate while the domain answers with a placeholder', () => {
    const settling = domain({
      active: true,
      dns: { found: ['203.0.113.10'], cname: null, expected: ['203.0.113.10'], matches: true },
      edge: {
        reaches: true,
        problem: null,
        from: 'outside',
        certificate: { ...trusted, trusted: false, issuer: 'TRAEFIK DEFAULT CERT', problem: 'It is a placeholder.' },
      },
    })
    expect(summarize(settling).label).toBe('Waiting for the certificate')
    expect(isSettling(settling)).toBe(true)
  })

  it('works once requests arrive and the certificate is trusted', () => {
    const working = domain({
      active: true,
      dns: { found: ['203.0.113.10'], cname: null, expected: ['203.0.113.10'], matches: true },
      edge: { reaches: true, problem: null, from: 'outside', certificate: trusted },
    })
    const summary = summarize(working)
    expect(summary).toMatchObject({ label: 'Working', tone: 'success' })
    expect(summary.certificate.text).toContain("Let's Encrypt")
    expect(isSettling(working)).toBe(false)
  })

  it('says so when a served domain does not arrive', () => {
    const lost = domain({
      active: true,
      dns: { found: ['203.0.113.10'], cname: null, expected: ['203.0.113.10'], matches: true },
    })
    expect(summarize(lost).label).toBe('Not reaching Socket')
    expect(summarize(lost).reach.state).toBe('problem')
  })
})

describe('edgeNote', () => {
  const base = { proxy: null, platform: null, container: null }

  it('tells an OpenShip user to add the domain there too', () => {
    const note = edgeNote({ ...base, kind: 'platform', platform: 'openship', proxy: 'openship-edge' })
    expect(note).toMatchObject({ type: 'warning' })
    expect(note?.text).toContain('OpenShip')
  })

  it('needs nothing from the user behind Traefik or on its own', () => {
    expect(edgeNote({ ...base, kind: 'traefik', proxy: 'dokploy-traefik' })?.type).toBe('default')
    expect(edgeNote({ ...base, kind: 'own' })?.type).toBe('default')
  })

  it('shows why domains cannot be served', () => {
    expect(edgeNote({ ...base, kind: 'unknown', error: 'No helper' })).toMatchObject({
      type: 'warning',
      text: 'No helper',
    })
  })
})
