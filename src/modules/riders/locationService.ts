import type { Redis } from "ioredis";
import { AppError } from "../../errors.js";
import {
  GEO_MAX_LAT,
  onlineKey,
  PRESENCE_TTL_SEC,
  RIDERS_GEO_KEY,
  RIDERS_LAST_PING_KEY,
} from "./presence.js";

/** Accepted body spellings of a location ping. */
export type LocationBody = {
  lat?: number;
  lng?: number;
  latitude?: number;
  longitude?: number;
};

/**
 * Normalize `{lat,lng}` / `{latitude,longitude}` and enforce the coordinate
 * ranges. Anything outside the planet is a 400 VALIDATION_ERROR.
 */
export function parseCoordinates(body: LocationBody): { lat: number; lng: number } {
  const lat = body.lat ?? body.latitude;
  const lng = body.lng ?? body.longitude;
  if (
    typeof lat !== "number" ||
    !Number.isFinite(lat) ||
    lat < -90 ||
    lat > 90 ||
    typeof lng !== "number" ||
    !Number.isFinite(lng) ||
    lng < -180 ||
    lng > 180
  ) {
    throw new AppError(
      "VALIDATION_ERROR",
      400,
      "lat must be within [-90, 90] and lng within [-180, 180]",
    );
  }
  return { lat, lng };
}

/**
 * Record one rider ping in a single pipeline: its GEO position, a presence key
 * with a 60 s TTL, and its last-ping score. One round trip on the hot path.
 */
export async function recordPing(
  redis: Redis,
  riderId: string,
  lat: number,
  lng: number,
  now: Date,
): Promise<void> {
  const at = now.getTime();
  // Redis GEO only indexes latitudes within the Web-Mercator limit; a ping at
  // the poles is still a valid ping, so clamp just the index value.
  const geoLat = Math.max(-GEO_MAX_LAT, Math.min(GEO_MAX_LAT, lat));
  const results = await redis
    .pipeline()
    // GEOADD takes longitude before latitude.
    .geoadd(RIDERS_GEO_KEY, lng, geoLat, riderId)
    .set(onlineKey(riderId), String(at), "EX", PRESENCE_TTL_SEC)
    .zadd(RIDERS_LAST_PING_KEY, at, riderId)
    .exec();

  if (results) {
    for (const [error] of results) {
      if (error) throw error;
    }
  }
}
