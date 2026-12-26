export interface Coordinates {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_METERS = 6_371_000;

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

/**
 * Computes great-circle Haversine distance in meters between two WGS84 coordinates.
 */
export function haversineDistanceMeters(a: Coordinates, b: Coordinates): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);

  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

export interface EtaParams {
  status: string;
  rider: { lat: number; lng: number; online: boolean } | null;
  restaurant: Coordinates;
  delivery: Coordinates;
  averageSpeedKmh?: number;
  circuityFactor?: number;
}

/**
 * Deterministic straight-line-based travel model (Haversine * circuityFactor / speed).
 * Not actual road-network navigation. Returns null when ETA cannot be reliably estimated.
 */
export function calculateEtaSeconds(params: EtaParams): number | null {
  const {
    status,
    rider,
    restaurant,
    delivery,
    averageSpeedKmh = 25,
    circuityFactor = 1.3,
  } = params;

  if (status === 'DELIVERED') {
    return 0;
  }

  if (status === 'CANCELLED') {
    return null;
  }

  if (!rider || !rider.online) {
    return null;
  }

  const speedMetersPerSec = (averageSpeedKmh * 1000) / 3600;
  if (speedMetersPerSec <= 0) {
    return null;
  }

  let straightLineMeters: number;
  if (status === 'PICKED_UP') {
    straightLineMeters = haversineDistanceMeters(rider, delivery);
  } else {
    // Before pickup (PLACED, ACCEPTED, READY): rider -> restaurant -> customer
    straightLineMeters =
      haversineDistanceMeters(rider, restaurant) + haversineDistanceMeters(restaurant, delivery);
  }

  const estimatedRouteMeters = straightLineMeters * circuityFactor;
  return Math.max(1, Math.round(estimatedRouteMeters / speedMetersPerSec));
}
