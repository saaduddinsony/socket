import { geoDistance } from 'd3-geo'

import type { LonLat } from './ServerGlobe.utils'

/**
 * Cities where servers are commonly hosted, for the location picker. The list ships with
 * Studio, so picking a place asks no outside service. Any other place can be set by
 * clicking the globe and typing a name.
 */
export interface KnownPlace {
  name: string
  latitude: number
  longitude: number
}

export const KNOWN_PLACES: KnownPlace[] = [
  { name: 'Amsterdam, Netherlands', latitude: 52.37, longitude: 4.9 },
  { name: 'Ashburn, United States', latitude: 39.04, longitude: -77.49 },
  { name: 'Atlanta, United States', latitude: 33.75, longitude: -84.39 },
  { name: 'Auckland, New Zealand', latitude: -36.85, longitude: 174.76 },
  { name: 'Bahrain', latitude: 26.07, longitude: 50.56 },
  { name: 'Bangkok, Thailand', latitude: 13.76, longitude: 100.5 },
  { name: 'Bengaluru, India', latitude: 12.97, longitude: 77.59 },
  { name: 'Berlin, Germany', latitude: 52.52, longitude: 13.4 },
  { name: 'Cairo, Egypt', latitude: 30.04, longitude: 31.24 },
  { name: 'Cape Town, South Africa', latitude: -33.92, longitude: 18.42 },
  { name: 'Chennai, India', latitude: 13.08, longitude: 80.27 },
  { name: 'Chicago, United States', latitude: 41.88, longitude: -87.63 },
  { name: 'Colombo, Sri Lanka', latitude: 6.93, longitude: 79.86 },
  { name: 'Dallas, United States', latitude: 32.78, longitude: -96.8 },
  { name: 'Delhi, India', latitude: 28.61, longitude: 77.21 },
  { name: 'Dhaka, Bangladesh', latitude: 23.81, longitude: 90.41 },
  { name: 'Dubai, United Arab Emirates', latitude: 25.2, longitude: 55.27 },
  { name: 'Dublin, Ireland', latitude: 53.35, longitude: -6.26 },
  { name: 'Falkenstein, Germany', latitude: 50.48, longitude: 12.37 },
  { name: 'Frankfurt, Germany', latitude: 50.11, longitude: 8.68 },
  { name: 'Helsinki, Finland', latitude: 60.17, longitude: 24.94 },
  { name: 'Hong Kong', latitude: 22.32, longitude: 114.17 },
  { name: 'Hyderabad, India', latitude: 17.39, longitude: 78.49 },
  { name: 'Istanbul, Türkiye', latitude: 41.01, longitude: 28.98 },
  { name: 'Jakarta, Indonesia', latitude: -6.21, longitude: 106.85 },
  { name: 'Johannesburg, South Africa', latitude: -26.2, longitude: 28.05 },
  { name: 'Karachi, Pakistan', latitude: 24.86, longitude: 67.0 },
  { name: 'Kuala Lumpur, Malaysia', latitude: 3.14, longitude: 101.69 },
  { name: 'Lagos, Nigeria', latitude: 6.52, longitude: 3.38 },
  { name: 'London, United Kingdom', latitude: 51.51, longitude: -0.13 },
  { name: 'Los Angeles, United States', latitude: 34.05, longitude: -118.24 },
  { name: 'Madrid, Spain', latitude: 40.42, longitude: -3.7 },
  { name: 'Manila, Philippines', latitude: 14.6, longitude: 120.98 },
  { name: 'Melbourne, Australia', latitude: -37.81, longitude: 144.96 },
  { name: 'Mexico City, Mexico', latitude: 19.43, longitude: -99.13 },
  { name: 'Miami, United States', latitude: 25.76, longitude: -80.19 },
  { name: 'Milan, Italy', latitude: 45.46, longitude: 9.19 },
  { name: 'Montreal, Canada', latitude: 45.5, longitude: -73.57 },
  { name: 'Mumbai, India', latitude: 19.08, longitude: 72.88 },
  { name: 'Nairobi, Kenya', latitude: -1.29, longitude: 36.82 },
  { name: 'New York, United States', latitude: 40.71, longitude: -74.01 },
  { name: 'Nuremberg, Germany', latitude: 49.45, longitude: 11.08 },
  { name: 'Osaka, Japan', latitude: 34.69, longitude: 135.5 },
  { name: 'Paris, France', latitude: 48.86, longitude: 2.35 },
  { name: 'Portland, United States', latitude: 45.52, longitude: -122.68 },
  { name: 'Riyadh, Saudi Arabia', latitude: 24.71, longitude: 46.68 },
  { name: 'San Francisco, United States', latitude: 37.77, longitude: -122.42 },
  { name: 'San Jose, United States', latitude: 37.34, longitude: -121.89 },
  { name: 'Santiago, Chile', latitude: -33.45, longitude: -70.67 },
  { name: 'São Paulo, Brazil', latitude: -23.55, longitude: -46.63 },
  { name: 'Seattle, United States', latitude: 47.61, longitude: -122.33 },
  { name: 'Seoul, South Korea', latitude: 37.57, longitude: 126.98 },
  { name: 'Singapore', latitude: 1.35, longitude: 103.82 },
  { name: 'Stockholm, Sweden', latitude: 59.33, longitude: 18.07 },
  { name: 'Sydney, Australia', latitude: -33.87, longitude: 151.21 },
  { name: 'Taipei, Taiwan', latitude: 25.03, longitude: 121.57 },
  { name: 'Tel Aviv, Israel', latitude: 32.09, longitude: 34.78 },
  { name: 'Tokyo, Japan', latitude: 35.68, longitude: 139.69 },
  { name: 'Toronto, Canada', latitude: 43.65, longitude: -79.38 },
  { name: 'Vienna, Austria', latitude: 48.21, longitude: 16.37 },
  { name: 'Warsaw, Poland', latitude: 52.23, longitude: 21.01 },
  { name: 'Zurich, Switzerland', latitude: 47.38, longitude: 8.54 },
]

const plain = (text: string) =>
  text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()

/** Places matching what was typed: names that start with it first, then names that contain it. */
export function searchPlaces(query: string, limit = 5): KnownPlace[] {
  const wanted = plain(query)
  if (!wanted) return []
  const starts: KnownPlace[] = []
  const contains: KnownPlace[] = []
  KNOWN_PLACES.forEach((place) => {
    const name = plain(place.name)
    if (name.startsWith(wanted)) starts.push(place)
    else if (name.includes(wanted)) contains.push(place)
  })
  return [...starts, ...contains].slice(0, limit)
}

/** The known place nearest to a point, if one is within about 150 km. Used to suggest a name. */
export function nearestPlace(point: LonLat): KnownPlace | null {
  let best: KnownPlace | null = null
  let bestDistance = 150 / 6371
  KNOWN_PLACES.forEach((place) => {
    const distance = geoDistance(point, [place.longitude, place.latitude])
    if (distance < bestDistance) {
      best = place
      bestDistance = distance
    }
  })
  return best
}
