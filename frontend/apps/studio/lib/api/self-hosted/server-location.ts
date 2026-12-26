/**
 * Where this server is, as the operator set it. Socket cannot know the location of the
 * machine it runs on, so nothing is assumed: without the settings Studio says "This
 * server" and puts no pin on the map.
 *
 * SOCKET_SERVER_LOCATION     free text, for example "Frankfurt, Germany"
 * SOCKET_SERVER_COORDINATES  "latitude,longitude", for example "50.11,8.68"
 */
export type ServerLocation = {
  configured: boolean;
  region: string;
  regionCode: string;
  city: string | null;
  country: string | null;
  /** [longitude, latitude], the order the map component expects */
  coordinates: [number, number] | null;
};

export const UNKNOWN_REGION_NAME = "This server";
export const UNKNOWN_REGION_CODE = "self-hosted";

const MAX_NAME_LENGTH = 80;

function parseCoordinates(value: string | undefined): [number, number] | null {
  if (!value) return null;
  const parts = value.split(",").map((part) => part.trim());
  if (parts.length !== 2 || parts.some((part) => part === "")) return null;
  const latitude = Number(parts[0]);
  const longitude = Number(parts[1]);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180)
    return null;
  return [longitude, latitude];
}

export function readServerLocation(
  env: Record<string, string | undefined> = process.env,
): ServerLocation {
  const name = (env.SOCKET_SERVER_LOCATION ?? "")
    .trim()
    .slice(0, MAX_NAME_LENGTH);
  const coordinates = parseCoordinates(env.SOCKET_SERVER_COORDINATES);

  if (!name) {
    return {
      configured: false,
      region: UNKNOWN_REGION_NAME,
      regionCode: UNKNOWN_REGION_CODE,
      city: null,
      country: null,
      coordinates,
    };
  }

  const [first, ...rest] = name.split(",").map((part) => part.trim());
  return {
    configured: true,
    region: name,
    regionCode: UNKNOWN_REGION_CODE,
    city: first || null,
    country: rest.length > 0 ? rest[rest.length - 1] || null : null,
    coordinates,
  };
}
