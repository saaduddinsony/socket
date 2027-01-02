// The services a project can switch on beside its database, Auth, Data API and storage.
//
// One file per service. A service says what it costs, which containers and volumes it
// needs, which settings of the project's other containers it changes, and which routes it
// adds to the gateway. Those parts are pure: settings in, descriptions out. What has to
// talk to something (Docker, another service) goes in `hooks`, and gets its tools handed in.
//
// To add a service: write services/<name>.mjs in the shape below and list it here.
//
//   name         the key in a project's `services` setting
//   label        what the dashboard calls it
//   memoryMb     about how much memory it takes per project while idle (measured)
//   needs        the default stack's containers it copies its image and settings from;
//                when one is missing, the service is not available on this server
//   roles        its containers, named socket-<ref>-<role>, in the order they start
//   volumes      its volumes, named socket-<ref>-<volume>; kept when it is switched off
//   containers   (ctx) => [{role, name, body}]
//   coreEnv      (ctx, enabled) => {storage: {SETTING: 'value' | null}}
//   coreOnKeylessNetwork  which of the project's own containers join the network of the
//                containers that ask for no key, while the service is on
//   gateway      (toolkit) => [route blocks]; see kong.mjs
//   hooks        {before, after, disable, status}: async (ctx, tools)

import ai from './ai.mjs'
import functions from './functions.mjs'
import images from './images.mjs'
import realtime from './realtime.mjs'

import { checkSigning, serviceKeys } from '../signing.mjs'
import { assertSecret, envToMap, labels, mapToEnv, networking, projectNames, projectResource } from '../spec.mjs'

export const SERVICES = [realtime, functions, images, ai]

const byName = new Map(SERVICES.map((service) => [service.name, service]))

/** A project's switches as sent by Studio, checked: every known service, on or off. */
export function normalizeServices(input) {
  const wanted = {}
  if (input !== undefined && input !== null && (typeof input !== 'object' || Array.isArray(input))) {
    throw new Error('services must be an object such as {"realtime": true}')
  }
  for (const key of Object.keys(input ?? {})) {
    if (!byName.has(key)) throw new Error(`There is no service named "${key}"`)
    if (typeof input[key] !== 'boolean') throw new Error(`services.${key} must be true or false`)
  }
  for (const service of SERVICES) wanted[service.name] = input?.[service.name] === true
  return wanted
}

/** The services that are switched on, in the order they start. Unknown names are ignored. */
export function enabledServices(input) {
  if (!input || typeof input !== 'object') return []
  return SERVICES.filter((service) => input[service.name] === true)
}

/** Every container role a service can add to a project. */
export const SERVICE_ROLES = SERVICES.flatMap((service) => service.roles)

/** Every default container the services copy from. */
export const SERVICE_NEEDS = [...new Set(SERVICES.flatMap((service) => service.needs))]

export function serviceVolumes(ref, service) {
  return service.volumes.map((volume) => projectResource(ref, volume))
}

export function allServiceVolumes(ref) {
  return SERVICES.flatMap((service) => serviceVolumes(ref, service))
}

/** The default containers a service needs and this server does not have. */
export function missingFor(service, base) {
  return service.needs.filter((role) => !base[role])
}

/**
 * What a service's pure parts are given.
 * @param {object} input
 * @param {string} input.ref
 * @param {Record<string, object | null>} input.base  `docker inspect` of the default containers, by role
 * @param {string} input.network
 * @param {{jwtSecret: string, anonKey: string, serviceKey: string, dbPassword: string}} input.secrets
 * @param {object} [input.signing]  the signing keys in use, once the first secret was replaced
 * @param {Record<string, string>} [input.serviceSecrets]  secrets of the services, kept by Studio
 * @param {string} input.apiExternalUrl
 * @param {string} [input.gatewayUrl]  the gateway as other containers reach it
 * @param {string} [input.keylessNetwork]  where containers that ask for no key listen
 * @param {string | null} [input.functionsNetwork]  where the project's functions run, when it has a network of its own for them
 * @param {boolean} [input.ownProviderKeys]  whether its AI service starts without the server's keys of providers
 * @param {{host?: string, port?: number}} [input.database]  where the project's database is, when not beside the helper
 */
export function serviceContext({
  ref,
  base,
  network,
  secrets,
  signing,
  serviceSecrets = {},
  apiExternalUrl,
  gatewayUrl = 'http://kong:8000',
  keylessNetwork = 'default-project-images',
  functionsNetwork = null,
  ownProviderKeys = process.env.SOCKET_ASSISTANT?.trim().toLowerCase() === 'server',
  database = {},
}) {
  const names = projectNames(ref)
  const checked = {
    jwtSecret: assertSecret('jwtSecret', secrets?.jwtSecret),
    anonKey: assertSecret('anonKey', secrets?.anonKey),
    serviceKey: assertSecret('serviceKey', secrets?.serviceKey),
    dbPassword: assertSecret('dbPassword', secrets?.dbPassword),
  }
  const checkedSigning = checkSigning(signing)
  const dbHost = database.host || names.db
  const dbPort = Number(database.port || 5432)
  const dbName = envToMap(base.db?.Config?.Env).get('POSTGRES_DB') || 'postgres'
  const trim = (value) => String(value || '').replace(/\/+$/, '')
  return {
    ref,
    names,
    base,
    network,
    keylessNetwork,
    functionsNetwork,
    ownProviderKeys,
    secrets: checked,
    signing: checkedSigning,
    /** The keys to work with, and the others that are accepted */
    keys: serviceKeys(checked, checkedSigning),
    serviceSecrets,
    dbHost,
    dbPort,
    dbName,
    dbUrl: (user) => `postgres://${user}:${checked.dbPassword}@${dbHost}:${dbPort}/${dbName}`,
    publicUrl: `${trim(apiExternalUrl)}/projects/${ref}`,
    gatewayUrl: `${trim(gatewayUrl)}/projects/${ref}`,
    resource: (suffix) => projectResource(ref, suffix),
    /** A container copied from a default one, with other settings. */
    copy(role, source, env, hostConfig = {}, overrides = {}) {
      const name = projectResource(ref, role)
      return {
        role,
        name,
        body: {
          Image: source.Config.Image,
          Env: mapToEnv(env),
          Cmd: source.Config.Cmd,
          Entrypoint: source.Config.Entrypoint,
          Healthcheck: source.Config.Healthcheck,
          Labels: labels(ref, role),
          HostConfig: {
            RestartPolicy: { Name: 'unless-stopped' },
            NetworkMode: network,
            ...hostConfig,
          },
          NetworkingConfig: networking(network, name),
          ...overrides,
        },
      }
    },
  }
}

/** The settings of the project's own containers that the switches decide, by role. */
export function coreEnvFor(ctx, wanted) {
  const env = {}
  for (const service of SERVICES) {
    if (!service.coreEnv) continue
    for (const [role, values] of Object.entries(service.coreEnv(ctx, wanted[service.name] === true))) {
      env[role] = { ...(env[role] ?? {}), ...values }
    }
  }
  return env
}

/** Which of the project's own containers are on the network of the keyless ones, by role. */
export function coreOnKeylessNetwork(wanted) {
  const roles = {}
  for (const service of SERVICES) {
    for (const role of service.coreOnKeylessNetwork ?? []) {
      roles[role] = roles[role] || wanted[service.name] === true
    }
  }
  return roles
}

/** What the dashboard shows about each service. */
export function describeServices(base) {
  return SERVICES.map((service) => ({
    name: service.name,
    label: service.label,
    description: service.description,
    memoryMb: service.memoryMb,
    available: missingFor(service, base).length === 0,
    missing: missingFor(service, base),
  }))
}
