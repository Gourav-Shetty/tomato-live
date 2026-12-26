export type LatLng = { lat: number; lng: number };

/** Map viewport (Bengaluru core). Aspect matches the 800x560 SVG viewBox. */
export const MAP_W = 800;
export const MAP_H = 560;
export const MAP_BOUNDS = { minLat: 12.895, maxLat: 13.005, minLng: 77.545, maxLng: 77.705 };

export function project(point: LatLng): { x: number; y: number } {
  const x = ((point.lng - MAP_BOUNDS.minLng) / (MAP_BOUNDS.maxLng - MAP_BOUNDS.minLng)) * MAP_W;
  const y = ((MAP_BOUNDS.maxLat - point.lat) / (MAP_BOUNDS.maxLat - MAP_BOUNDS.minLat)) * MAP_H;
  return { x, y };
}

export function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function lerpPoint(a: LatLng, b: LatLng, t: number): LatLng {
  return { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
}

export function formatKm(km: number | null | undefined): string {
  if (km === null || km === undefined) return "—";
  if (km < 1) return `${Math.round(km * 1000)} m`;
  return `${km.toFixed(1)} km`;
}

export const NEIGHBOURHOODS: Array<{ name: string; lat: number; lng: number }> = [
  { name: "MG Road", lat: 12.9756, lng: 77.6066 },
  { name: "Indiranagar", lat: 12.9784, lng: 77.6408 },
  { name: "Koramangala", lat: 12.9352, lng: 77.6245 },
  { name: "HSR Layout", lat: 12.9121, lng: 77.6446 },
  { name: "Jayanagar", lat: 12.9299, lng: 77.5826 },
  { name: "BTM Layout", lat: 12.9166, lng: 77.6101 },
  { name: "Ulsoor", lat: 12.9825, lng: 77.6206 },
  { name: "Richmond Town", lat: 12.9605, lng: 77.6200 },
  { name: "Shivajinagar", lat: 12.9857, lng: 77.6057 },
  { name: "Wilson Garden", lat: 12.9480, lng: 77.5960 },
];

export function nearestArea(point: LatLng): string {
  let best = NEIGHBOURHOODS[0];
  let bestKm = Infinity;
  for (const n of NEIGHBOURHOODS) {
    const km = haversineKm(point, n);
    if (km < bestKm) {
      bestKm = km;
      best = n;
    }
  }
  return best.name;
}

export const RIDER_START: LatLng = { lat: 12.9756, lng: 77.6066 };

export type DeliverySpot = { id: string; label: string; address: string; lat: number; lng: number };

export const DELIVERY_SPOTS: DeliverySpot[] = [
  { id: "indiranagar", label: "Home", address: "100 Ft Road, Indiranagar", lat: 12.9784, lng: 77.6408 },
  { id: "koramangala", label: "Work", address: "4th Block, Koramangala", lat: 12.9352, lng: 77.6245 },
  { id: "hsr", label: "Friend's place", address: "Sector 2, HSR Layout", lat: 12.9121, lng: 77.6446 },
  { id: "mgroad", label: "MG Road", address: "MG Road Metro, Shivajinagar", lat: 12.9756, lng: 77.6066 },
  { id: "jayanagar", label: "Family", address: "4th Block, Jayanagar", lat: 12.9299, lng: 77.5826 },
];
