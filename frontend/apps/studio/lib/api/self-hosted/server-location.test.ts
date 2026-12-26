import { describe, expect, it } from "vitest";

import {
  readServerLocation,
  UNKNOWN_REGION_CODE,
  UNKNOWN_REGION_NAME,
} from "./server-location";

describe("readServerLocation", () => {
  it("assumes no place when nothing is set", () => {
    expect(readServerLocation({})).toEqual({
      configured: false,
      region: UNKNOWN_REGION_NAME,
      regionCode: UNKNOWN_REGION_CODE,
      city: null,
      country: null,
      coordinates: null,
    });
  });

  it("uses the name the operator set and splits city and country", () => {
    const location = readServerLocation({
      SOCKET_SERVER_LOCATION: " Frankfurt, Germany ",
    });
    expect(location.configured).toBe(true);
    expect(location.region).toBe("Frankfurt, Germany");
    expect(location.city).toBe("Frankfurt");
    expect(location.country).toBe("Germany");
  });

  it("keeps a name without a comma as the city only", () => {
    const location = readServerLocation({ SOCKET_SERVER_LOCATION: "Dhaka" });
    expect(location.city).toBe("Dhaka");
    expect(location.country).toBeNull();
  });

  it("reads latitude,longitude and hands the map longitude first", () => {
    const location = readServerLocation({
      SOCKET_SERVER_LOCATION: "Frankfurt",
      SOCKET_SERVER_COORDINATES: "50.11, 8.68",
    });
    expect(location.coordinates).toEqual([8.68, 50.11]);
  });

  it.each(["", "abc", "50.11", "91,8", "50,181", "50,8,1", ","])(
    "ignores coordinates that are not a place: %s",
    (value) => {
      expect(
        readServerLocation({ SOCKET_SERVER_COORDINATES: value }).coordinates,
      ).toBeNull();
    },
  );

  it("cuts an overlong name", () => {
    const location = readServerLocation({
      SOCKET_SERVER_LOCATION: "x".repeat(500),
    });
    expect(location.region).toHaveLength(80);
  });
});
