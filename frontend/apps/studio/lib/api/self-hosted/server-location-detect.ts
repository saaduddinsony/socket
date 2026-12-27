import { promises as dns } from 'dns'
import { promises as fs } from 'fs'
import path from 'path'

import { COUNTRY_PLACES } from './ip-country-places'

/**
 * Finds where this server is without being told, in two steps.
 *
 * 1. The hosting company. Clouds answer a few questions about a machine at one fixed
 *    link-local address that only the machine itself can reach. Only the region is asked
 *    for, one fixed path per company. Nothing else at that address is read, and no part
 *    of a request to Studio can change the address or the path.
 * 2. Otherwise the server's own public address, found by looking up its own domain name,
 *    is matched against a country list that ships with Studio (public/geo, from DB-IP).
 *    The address is never sent to a lookup service. A domain behind a proxy such as
 *    Cloudflare points at the proxy, not the server, so that case gives no answer.
 *
 * A place set in the dashboard or the environment always wins over both.
 */

export interface DetectedLocation {
  name: string
  latitude: number | null
  longitude: number | null
  /** "region": the hosting company said so. "country": worked out from the address, so only roughly. */
  accuracy: 'region' | 'country'
  /** For the dashboard to say where the answer came from, e.g. "Oracle Cloud ap-singapore-1". */
  via: string
}

type Place = [name: string, latitude: number, longitude: number]

const CITIES: Record<string, Place> = {
  abudhabi: ['Abu Dhabi, United Arab Emirates', 24.45, 54.38],
  amsterdam: ['Amsterdam, Netherlands', 52.37, 4.9],
  ashburn: ['Ashburn, United States', 39.04, -77.49],
  atlanta: ['Atlanta, United States', 33.75, -84.39],
  bahrain: ['Bahrain', 26.07, 50.56],
  bangkok: ['Bangkok, Thailand', 13.76, 100.5],
  batam: ['Batam, Indonesia', 1.05, 104.03],
  belgium: ['Saint-Ghislain, Belgium', 50.45, 3.82],
  bengaluru: ['Bengaluru, India', 12.97, 77.59],
  berlin: ['Berlin, Germany', 52.52, 13.4],
  bogota: ['Bogotá, Colombia', 4.71, -74.07],
  calgary: ['Calgary, Canada', 51.05, -114.07],
  capetown: ['Cape Town, South Africa', -33.92, 18.42],
  cardiff: ['Cardiff, United Kingdom', 51.48, -3.18],
  chennai: ['Chennai, India', 13.08, 80.27],
  chicago: ['Chicago, United States', 41.88, -87.63],
  chuncheon: ['Chuncheon, South Korea', 37.88, 127.73],
  columbus: ['Columbus, United States', 39.96, -83.0],
  dallas: ['Dallas, United States', 32.78, -96.8],
  dammam: ['Dammam, Saudi Arabia', 26.43, 50.1],
  delhi: ['Delhi, India', 28.61, 77.21],
  doha: ['Doha, Qatar', 25.29, 51.53],
  dubai: ['Dubai, United Arab Emirates', 25.2, 55.27],
  dublin: ['Dublin, Ireland', 53.35, -6.26],
  falkenstein: ['Falkenstein, Germany', 50.48, 12.37],
  finland: ['Hamina, Finland', 60.57, 27.2],
  frankfurt: ['Frankfurt, Germany', 50.11, 8.68],
  helsinki: ['Helsinki, Finland', 60.17, 24.94],
  hongkong: ['Hong Kong', 22.32, 114.17],
  hyderabad: ['Hyderabad, India', 17.39, 78.49],
  iowa: ['Iowa, United States', 41.26, -95.86],
  jakarta: ['Jakarta, Indonesia', -6.21, 106.85],
  jeddah: ['Jeddah, Saudi Arabia', 21.49, 39.19],
  jerusalem: ['Jerusalem, Israel', 31.77, 35.21],
  johannesburg: ['Johannesburg, South Africa', -26.2, 28.05],
  jovanovac: ['Jovanovac, Serbia', 44.07, 20.9],
  kualalumpur: ['Kuala Lumpur, Malaysia', 3.14, 101.69],
  lasvegas: ['Las Vegas, United States', 36.17, -115.14],
  london: ['London, United Kingdom', 51.51, -0.13],
  losangeles: ['Los Angeles, United States', 34.05, -118.24],
  madrid: ['Madrid, Spain', 40.42, -3.7],
  marseille: ['Marseille, France', 43.3, 5.37],
  melbourne: ['Melbourne, Australia', -37.81, 144.96],
  milan: ['Milan, Italy', 45.46, 9.19],
  monterrey: ['Monterrey, Mexico', 25.69, -100.32],
  montreal: ['Montreal, Canada', 45.5, -73.57],
  mumbai: ['Mumbai, India', 19.08, 72.88],
  netherlands: ['Eemshaven, Netherlands', 53.44, 6.83],
  newyork: ['New York, United States', 40.71, -74.01],
  nuremberg: ['Nuremberg, Germany', 49.45, 11.08],
  oregon: ['Oregon, United States', 45.6, -121.18],
  osaka: ['Osaka, Japan', 34.69, 135.5],
  oslo: ['Oslo, Norway', 59.91, 10.75],
  paris: ['Paris, France', 48.86, 2.35],
  phoenix: ['Phoenix, United States', 33.45, -112.07],
  portland: ['Portland, United States', 45.52, -122.68],
  pune: ['Pune, India', 18.52, 73.86],
  quebec: ['Quebec City, Canada', 46.81, -71.21],
  queretaro: ['Querétaro, Mexico', 20.59, -100.39],
  riyadh: ['Riyadh, Saudi Arabia', 24.71, 46.68],
  saltlakecity: ['Salt Lake City, United States', 40.76, -111.89],
  sanantonio: ['San Antonio, United States', 29.42, -98.49],
  sanfrancisco: ['San Francisco, United States', 37.77, -122.42],
  sanjose: ['San Jose, United States', 37.34, -121.89],
  santiago: ['Santiago, Chile', -33.45, -70.67],
  saopaulo: ['São Paulo, Brazil', -23.55, -46.63],
  seattle: ['Seattle, United States', 47.61, -122.33],
  seoul: ['Seoul, South Korea', 37.57, 126.98],
  singapore: ['Singapore', 1.35, 103.82],
  southcarolina: ['South Carolina, United States', 33.2, -80.01],
  stockholm: ['Stockholm, Sweden', 59.33, 18.07],
  sydney: ['Sydney, Australia', -33.87, 151.21],
  taiwan: ['Changhua, Taiwan', 24.08, 120.54],
  telaviv: ['Tel Aviv, Israel', 32.09, 34.78],
  tokyo: ['Tokyo, Japan', 35.68, 139.69],
  toronto: ['Toronto, Canada', 43.65, -79.38],
  turin: ['Turin, Italy', 45.07, 7.69],
  valparaiso: ['Valparaíso, Chile', -33.05, -71.62],
  vinhedo: ['Vinhedo, Brazil', -23.03, -46.98],
  virginia: ['Virginia, United States', 37.43, -78.66],
  warsaw: ['Warsaw, Poland', 52.23, 21.01],
  zaragoza: ['Zaragoza, Spain', 41.65, -0.89],
  zurich: ['Zurich, Switzerland', 47.38, 8.54],
}

const AWS: Record<string, string> = {
  'us-east-1': 'ashburn', 'us-east-2': 'columbus', 'us-west-1': 'sanjose', 'us-west-2': 'portland',
  'ca-central-1': 'montreal', 'ca-west-1': 'calgary', 'sa-east-1': 'saopaulo', 'mx-central-1': 'queretaro',
  'eu-west-1': 'dublin', 'eu-west-2': 'london', 'eu-west-3': 'paris', 'eu-central-1': 'frankfurt',
  'eu-central-2': 'zurich', 'eu-north-1': 'stockholm', 'eu-south-1': 'milan', 'eu-south-2': 'zaragoza',
  'ap-south-1': 'mumbai', 'ap-south-2': 'hyderabad', 'ap-southeast-1': 'singapore', 'ap-southeast-2': 'sydney',
  'ap-southeast-3': 'jakarta', 'ap-southeast-4': 'melbourne', 'ap-southeast-5': 'kualalumpur',
  'ap-southeast-7': 'bangkok', 'ap-northeast-1': 'tokyo', 'ap-northeast-2': 'seoul', 'ap-northeast-3': 'osaka',
  'ap-east-1': 'hongkong', 'me-south-1': 'bahrain', 'me-central-1': 'dubai', 'il-central-1': 'telaviv',
  'af-south-1': 'capetown',
}

const GCP: Record<string, string> = {
  'us-central1': 'iowa', 'us-east1': 'southcarolina', 'us-east4': 'ashburn', 'us-east5': 'columbus',
  'us-south1': 'dallas', 'us-west1': 'oregon', 'us-west2': 'losangeles', 'us-west3': 'saltlakecity',
  'us-west4': 'lasvegas', 'northamerica-northeast1': 'montreal', 'northamerica-northeast2': 'toronto',
  'northamerica-south1': 'queretaro', 'southamerica-east1': 'saopaulo', 'southamerica-west1': 'santiago',
  'europe-west1': 'belgium', 'europe-west2': 'london', 'europe-west3': 'frankfurt', 'europe-west4': 'netherlands',
  'europe-west6': 'zurich', 'europe-west8': 'milan', 'europe-west9': 'paris', 'europe-west10': 'berlin',
  'europe-west12': 'turin', 'europe-north1': 'finland', 'europe-north2': 'stockholm', 'europe-central2': 'warsaw',
  'europe-southwest1': 'madrid', 'asia-south1': 'mumbai', 'asia-south2': 'delhi', 'asia-southeast1': 'singapore',
  'asia-southeast2': 'jakarta', 'asia-east1': 'taiwan', 'asia-east2': 'hongkong', 'asia-northeast1': 'tokyo',
  'asia-northeast2': 'osaka', 'asia-northeast3': 'seoul', 'australia-southeast1': 'sydney',
  'australia-southeast2': 'melbourne', 'me-west1': 'telaviv', 'me-central1': 'doha', 'me-central2': 'dammam',
  'africa-south1': 'johannesburg',
}

const AZURE: Record<string, string> = {
  eastus: 'virginia', eastus2: 'virginia', centralus: 'iowa', northcentralus: 'chicago',
  southcentralus: 'sanantonio', westus: 'sanfrancisco', westus2: 'seattle', westus3: 'phoenix',
  canadacentral: 'toronto', canadaeast: 'quebec', brazilsouth: 'saopaulo', mexicocentral: 'queretaro',
  northeurope: 'dublin', westeurope: 'amsterdam', uksouth: 'london', ukwest: 'cardiff',
  francecentral: 'paris', germanywestcentral: 'frankfurt', switzerlandnorth: 'zurich', norwayeast: 'oslo',
  swedencentral: 'stockholm', polandcentral: 'warsaw', italynorth: 'milan', spaincentral: 'madrid',
  southeastasia: 'singapore', eastasia: 'hongkong', japaneast: 'tokyo', japanwest: 'osaka',
  koreacentral: 'seoul', centralindia: 'pune', southindia: 'chennai', westindia: 'mumbai',
  australiaeast: 'sydney', australiasoutheast: 'melbourne', uaenorth: 'dubai', qatarcentral: 'doha',
  israelcentral: 'telaviv', southafricanorth: 'johannesburg',
}

const HETZNER: Record<string, string> = {
  fsn1: 'falkenstein', nbg1: 'nuremberg', hel1: 'helsinki', ash: 'ashburn', hil: 'portland', sin: 'singapore',
}

const DIGITALOCEAN: Record<string, string> = {
  nyc: 'newyork', sfo: 'sanfrancisco', ams: 'amsterdam', sgp: 'singapore', lon: 'london',
  fra: 'frankfurt', tor: 'toronto', blr: 'bengaluru', syd: 'sydney', atl: 'atlanta',
}

/** The one address every probe goes to. It is a constant: nothing a caller sends can change it. */
const METADATA_ORIGIN = 'http://169.254.169.254'
const PROBE_TIMEOUT_MS = 800
const REGION_PATTERN = /^[a-z0-9][a-z0-9-]{1,39}$/

interface Probe {
  company: string
  path: string
  headers: Record<string, string>
  /** Turns the answer into a region code and the key of a city, or null when it is not understood. */
  read: (answer: string) => { region: string; city: string | undefined } | null
}

const oracleCity = (region: string) => region.split('-')[1]

export const PROBES: Probe[] = [
  {
    company: 'Oracle Cloud',
    path: '/opc/v2/instance/canonicalRegionName',
    headers: { Authorization: 'Bearer Oracle' },
    read: (region) => (/^[a-z]{2}-[a-z]+-\d$/.test(region) ? { region, city: oracleCity(region) } : null),
  },
  {
    company: 'Google Cloud',
    path: '/computeMetadata/v1/instance/zone',
    headers: { 'Metadata-Flavor': 'Google' },
    // "projects/<number>/zones/europe-west3-a": only the part after the last slash is kept
    read: (answer) => {
      const zone = answer.split('/').pop() ?? ''
      const region = zone.replace(/-[a-z]$/, '')
      return /^[a-z]+-[a-z]+\d+$/.test(region) ? { region, city: GCP[region] } : null
    },
  },
  {
    company: 'Azure',
    path: '/metadata/instance/compute/location?api-version=2021-02-01&format=text',
    headers: { Metadata: 'true' },
    read: (region) => (/^[a-z]+[a-z0-9]*$/.test(region) ? { region, city: AZURE[region] } : null),
  },
  {
    company: 'Hetzner',
    path: '/hetzner/v1/metadata/availability-zone',
    headers: {},
    read: (zone) => {
      const region = zone.split('-')[0]
      return /^[a-z]{3}\d?$/.test(region) && /-dc\d+$/.test(zone) ? { region, city: HETZNER[region] } : null
    },
  },
  {
    company: 'DigitalOcean',
    path: '/metadata/v1/region',
    headers: {},
    read: (region) =>
      /^[a-z]{3}\d$/.test(region) ? { region, city: DIGITALOCEAN[region.slice(0, 3)] } : null,
  },
  {
    company: 'AWS',
    path: '/latest/meta-data/placement/region',
    headers: {},
    read: (region) => (/^[a-z]{2}-[a-z]+-\d$/.test(region) ? { region, city: AWS[region] } : null),
  },
]

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>

async function ask(fetcher: Fetcher, path: string, init: RequestInit): Promise<string | null> {
  try {
    const response = await fetcher(`${METADATA_ORIGIN}${path}`, {
      ...init,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    if (!response.ok) return null
    // A region is a short word. Anything long is not one, and is not kept.
    const text = (await response.text()).trim()
    return text.length > 0 && text.length <= 120 ? text : null
  } catch {
    return null
  }
}

async function probe(fetcher: Fetcher, item: Probe): Promise<DetectedLocation | null> {
  let headers = item.headers
  if (item.company === 'AWS') {
    // AWS wants a short-lived token first where it is set to the newer mode. It is used for
    // this one question and dropped.
    const token = await ask(fetcher, '/latest/api/token', {
      method: 'PUT',
      headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '30' },
    })
    if (token && /^[A-Za-z0-9+/=_-]{20,}$/.test(token)) {
      headers = { 'X-aws-ec2-metadata-token': token }
    }
  }
  const answer = await ask(fetcher, item.path, { method: 'GET', headers })
  if (!answer) return null
  const found = item.read(answer.toLowerCase())
  if (!found || !REGION_PATTERN.test(found.region)) return null
  const city = found.city ? CITIES[found.city] : undefined
  return {
    name: city ? city[0] : found.region,
    latitude: city ? city[1] : null,
    longitude: city ? city[2] : null,
    accuracy: 'region',
    via: `${item.company} ${found.region}`,
  }
}

/** Asks the hosting company for the region. All companies are asked at once; at most one answers. */
export async function detectFromHostingCompany(
  fetcher: Fetcher = (url, init) => fetch(url, init)
): Promise<DetectedLocation | null> {
  const answers = await Promise.all(PROBES.map((item) => probe(fetcher, item)))
  return answers.find((answer) => answer !== null) ?? null
}

// Published by Cloudflare. A domain that resolves into these points at Cloudflare, not at the server.
const CLOUDFLARE_RANGES = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
]
const NOT_PUBLIC_RANGES = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/3',
]

export function ipv4ToNumber(address: string): number | null {
  const parts = address.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const byte = Number(part)
    if (byte > 255) return null
    value = value * 256 + byte
  }
  return value
}

function inRanges(value: number, ranges: string[]): boolean {
  return ranges.some((range) => {
    const [base, bits] = range.split('/')
    const start = ipv4ToNumber(base) ?? 0
    const size = 2 ** (32 - Number(bits))
    return value >= start && value < start + size
  })
}

export const isBehindCloudflare = (value: number) => inRanges(value, CLOUDFLARE_RANGES)
export const isPublicAddress = (value: number) => !inRanges(value, NOT_PUBLIC_RANGES)

/**
 * Reads the country of an IPv4 address from the list that ships with Studio.
 * Layout: "SKIP4C01", range count, country count (both uint32 LE), the first address of
 * each range (uint32 LE, ascending), the country index of each range (1 byte), then the
 * two-letter codes. "ZZ" means not assigned to a country.
 */
export function countryOfAddress(list: Buffer, value: number): string | null {
  if (list.length < 16 || list.toString('ascii', 0, 8) !== 'SKIP4C01') return null
  const ranges = list.readUInt32LE(8)
  const countries = list.readUInt32LE(12)
  const starts = 16
  const indexes = starts + ranges * 4
  const codes = indexes + ranges
  if (list.length < codes + countries * 2) return null
  let low = 0
  let high = ranges - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (list.readUInt32LE(starts + middle * 4) <= value) low = middle
    else high = middle - 1
  }
  const index = list[indexes + low]
  if (index >= countries) return null
  const code = list.toString('ascii', codes + index * 2, codes + index * 2 + 2)
  return code === 'ZZ' ? null : code
}

let countryList: Promise<Buffer | null> | undefined
function loadCountryList(): Promise<Buffer | null> {
  countryList ??= (async () => {
    // The file sits in public/geo; where that is depends on how Studio was started.
    const places = [
      path.join(process.cwd(), 'public', 'geo', 'ipv4-country.bin'),
      path.join(process.cwd(), 'apps', 'studio', 'public', 'geo', 'ipv4-country.bin'),
    ]
    for (const place of places) {
      try {
        return await fs.readFile(place)
      } catch {
        // try the next place
      }
    }
    return null
  })()
  return countryList
}

export interface AddressLookup {
  resolve: (hostname: string) => Promise<string | null>
  list: () => Promise<Buffer | null>
}

const defaultLookup: AddressLookup = {
  resolve: async (hostname) => {
    try {
      return (await dns.lookup(hostname, { family: 4 })).address
    } catch {
      return null
    }
  },
  list: loadCountryList,
}

/** Works out the country from the server's own domain name. Rough, and says so. */
export async function detectFromOwnAddress(
  hostname: string,
  lookup: AddressLookup = defaultLookup
): Promise<DetectedLocation | null> {
  const name = hostname.replace(/:\d+$/, '').trim().toLowerCase()
  if (!name || name === 'localhost') return null
  const address = ipv4ToNumber(name) !== null ? name : await lookup.resolve(name)
  const value = address ? ipv4ToNumber(address) : null
  if (value === null || !isPublicAddress(value) || isBehindCloudflare(value)) return null
  const list = await lookup.list()
  const code = list ? countryOfAddress(list, value) : null
  const place = code ? COUNTRY_PLACES[code] : undefined
  if (!place) return null
  return {
    name: place[0],
    latitude: place.length === 3 ? place[1] : null,
    longitude: place.length === 3 ? place[2] : null,
    accuracy: 'country',
    via: 'the address of this server',
  }
}

// The answer does not change while the server runs. "Nothing found" is asked again later,
// in case the network was not up yet.
const RETRY_AFTER_MS = 15 * 60 * 1000
let remembered: { answer: DetectedLocation | null; at: number } | undefined
let running: Promise<DetectedLocation | null> | undefined

export async function detectServerLocation(hostname: string): Promise<DetectedLocation | null> {
  if (remembered && (remembered.answer || Date.now() - remembered.at < RETRY_AFTER_MS)) {
    return remembered.answer
  }
  running ??= (async () => {
    try {
      const answer = (await detectFromHostingCompany()) ?? (await detectFromOwnAddress(hostname))
      remembered = { answer, at: Date.now() }
      return answer
    } catch {
      remembered = { answer: null, at: Date.now() }
      return null
    } finally {
      running = undefined
    }
  })()
  return running
}
