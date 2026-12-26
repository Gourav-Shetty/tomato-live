import type { ReactElement } from "react";
import { motion, useReducedMotion } from "motion/react";
import { MAP_H, MAP_W, NEIGHBOURHOODS, project, type LatLng } from "../lib/geo";
import type { OrderStatus } from "../lib/types";

type RouteMapProps = {
  restaurant: { name: string; lat: number; lng: number };
  delivery: LatLng | null;
  rider: LatLng | null;
  status?: OrderStatus;
  compact?: boolean;
  className?: string;
};

const ROADS_MAJOR = [
  "M 10 430 C 150 392, 260 408, 380 356 S 640 300, 800 248",
  "M 250 10 C 300 150, 360 260, 420 360 S 470 480, 500 560",
  "M 40 110 C 220 196, 420 300, 780 480",
  "M 130 540 C 260 380, 420 220, 710 40",
  "M 520 560 C 500 460, 560 380, 650 300",
  "M 170 200 C 320 136, 520 160, 630 262 S 560 424, 380 452 S 150 360, 170 200",
];

const ROADS_MINOR = [
  "M 60 250 C 160 230, 240 250, 330 210",
  "M 560 70 C 600 150, 640 190, 730 210",
  "M 90 470 C 180 450, 250 470, 330 500",
  "M 610 470 C 660 420, 700 400, 770 390",
  "M 330 60 C 350 120, 380 160, 430 190",
  "M 200 320 C 260 300, 320 310, 380 290",
  "M 470 250 C 520 230, 580 240, 640 210",
  "M 300 430 C 360 420, 420 430, 470 410",
];

const LABELS = ["Indiranagar", "Koramangala", "HSR Layout", "Jayanagar", "MG Road", "Ulsoor", "BTM Layout", "Richmond Town"];

function curve(a: { x: number; y: number }, b: { x: number; y: number }): { d: string; mid: { x: number; y: number } } {
  const mx = (a.x + b.x) / 2;
  const my = (a.y + b.y) / 2;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const bend = Math.min(64, len * 0.16);
  const cx = mx - (dy / len) * bend;
  const cy = my + (dx / len) * bend;
  return { d: `M ${a.x} ${a.y} Q ${cx} ${cy} ${b.x} ${b.y}`, mid: { x: 0.25 * a.x + 0.5 * cx + 0.25 * b.x, y: 0.25 * a.y + 0.5 * cy + 0.25 * b.y } };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function labelChip(x: number, y: number, text: string, tone: "ink" | "tomato" | "paper"): ReactElement {
  const width = Math.max(46, text.length * 6.2 + 18);
  const left = clamp(x - width / 2, 8, MAP_W - width - 8);
  const top = clamp(y - 40, 8, MAP_H - 30);
  const fill = tone === "ink" ? "#17130F" : tone === "tomato" ? "#E63B2E" : "#FFFDF8";
  const color = tone === "paper" ? "#17130F" : "#FFFDF8";
  return (
    <g transform={`translate(${left}, ${top})`}>
      <rect width={width} height={22} rx={11} fill={fill} opacity={tone === "paper" ? 0.96 : 0.94} />
      {tone === "paper" ? <rect width={width} height={22} rx={11} fill="none" stroke="#E2D7C6" /> : null}
      <text x={width / 2} y={14.5} textAnchor="middle" fontSize="9.5" fontFamily="Manrope Variable, sans-serif" fontWeight={700} fill={color} letterSpacing="0.02em">
        {text}
      </text>
    </g>
  );
}

export function RouteMap({ restaurant, delivery, rider, status, compact = false, className = "" }: RouteMapProps) {
  const reduce = useReducedMotion();
  const r = project(restaurant);
  const d = delivery ? project(delivery) : null;
  const riderPoint = rider ? project(rider) : null;
  const route = d ? curve(r, d) : null;

  const nextStop = status === "PICKED_UP" && d ? d : r;
  const riderLine = riderPoint ? curve(riderPoint, nextStop) : null;

  const restaurantLabel = restaurant.name.length > 20 ? `${restaurant.name.slice(0, 19)}…` : restaurant.name;

  return (
    <div className={`route-map ${className}`}>
      <svg viewBox={`0 0 ${MAP_W} ${MAP_H}`} className="h-full w-full" role="img" aria-label={`Map showing ${restaurant.name}${delivery ? " and the delivery address" : ""}`} preserveAspectRatio="xMidYMid slice">
        <defs>
          <pattern id="map-dots" width="26" height="26" patternUnits="userSpaceOnUse">
            <circle cx="2" cy="2" r="1" fill="#D8C9B2" />
          </pattern>
          <radialGradient id="map-glow" cx="50%" cy="45%" r="70%">
            <stop offset="0%" stopColor="#FBF5EA" />
            <stop offset="100%" stopColor="#EFE4D2" />
          </radialGradient>
        </defs>

        <rect width={MAP_W} height={MAP_H} fill="url(#map-glow)" />
        <rect width={MAP_W} height={MAP_H} fill="url(#map-dots)" opacity="0.7" />

        {/* Water and parks, placed from real coordinates */}
        <ellipse cx={project({ lat: 12.982, lng: 77.622 }).x} cy={project({ lat: 12.982, lng: 77.622 }).y} rx="46" ry="24" fill="#C9DDD2" opacity="0.85" transform={`rotate(-18 ${project({ lat: 12.982, lng: 77.622 }).x} ${project({ lat: 12.982, lng: 77.622 }).y})`} />
        <rect x={project({ lat: 12.979, lng: 77.592 }).x} y={project({ lat: 12.979, lng: 77.592 }).y} width="58" height="40" rx="14" fill="#D6E3CB" opacity="0.9" transform={`rotate(-12 ${project({ lat: 12.979, lng: 77.592 }).x} ${project({ lat: 12.979, lng: 77.592 }).y})`} />
        <circle cx={project({ lat: 12.934, lng: 77.584 }).x} cy={project({ lat: 12.934, lng: 77.584 }).y} r="22" fill="#D6E3CB" opacity="0.8" />

        {/* Roads: casing then fill */}
        <g fill="none" strokeLinecap="round">
          {ROADS_MAJOR.map((path) => (
            <path key={`casing-${path}`} d={path} stroke="#DCCDB7" strokeWidth="15" />
          ))}
          {ROADS_MAJOR.map((path) => (
            <path key={`fill-${path}`} d={path} stroke="#FAF4E9" strokeWidth="9.5" />
          ))}
          {ROADS_MINOR.map((path) => (
            <path key={`minor-${path}`} d={path} stroke="#E4D7C3" strokeWidth="5" />
          ))}
          {ROADS_MINOR.map((path) => (
            <path key={`minor-fill-${path}`} d={path} stroke="#F8F1E5" strokeWidth="2.6" />
          ))}
        </g>

        {!compact
          ? LABELS.map((name) => {
              const spot = NEIGHBOURHOODS.find((n) => n.name === name);
              if (!spot) return null;
              const p = project(spot);
              return (
                <text key={name} x={p.x} y={p.y + 18} textAnchor="middle" fontSize="8.5" fontFamily="JetBrains Mono Variable, monospace" fill="#9A8A74" letterSpacing="0.14em">
                  {name.toUpperCase()}
                </text>
              );
            })
          : null}

        {route ? (
          <>
            <path d={route.d} fill="none" stroke="#17130F" strokeOpacity="0.08" strokeWidth="10" strokeLinecap="round" />
            <motion.path
              d={route.d}
              fill="none"
              stroke="#E63B2E"
              strokeWidth="3.4"
              strokeLinecap="round"
              initial={reduce ? false : { pathLength: 0 }}
              animate={{ pathLength: 1 }}
              transition={{ duration: 1.1, ease: [0.22, 1, 0.36, 1] }}
            />
            {!reduce ? (
              <motion.path
                d={route.d}
                fill="none"
                stroke="#FFFDF8"
                strokeWidth="1.3"
                strokeLinecap="round"
                strokeDasharray="2 12"
                animate={{ strokeDashoffset: [0, -28] }}
                transition={{ duration: 1.6, repeat: Infinity, ease: "linear" }}
              />
            ) : null}
          </>
        ) : null}

        {riderLine && riderPoint ? (
          <motion.path
            d={riderLine.d}
            fill="none"
            stroke="#2F6B4F"
            strokeWidth="2.2"
            strokeDasharray="3 7"
            strokeLinecap="round"
            initial={reduce ? false : { opacity: 0 }}
            animate={{ opacity: 0.9 }}
            transition={{ duration: 0.4 }}
          />
        ) : null}

        {/* Restaurant marker */}
        <g transform={`translate(${r.x}, ${r.y})`}>
          <circle r="15" fill="#17130F" opacity="0.12" />
          <circle r="12.5" fill="#17130F" />
          <path d="M-4.5 -5.5v4.2a2.4 2.4 0 0 0 4.8 0v-4.2M-2.1 -5.5v11M4.5 -5.5c-1.6 0-2.6 1.4-2.6 3.4s1 3.2 2.6 3.2v4.4" stroke="#F6F1E7" strokeWidth="1.5" strokeLinecap="round" fill="none" />
        </g>
        {labelChip(r.x, r.y - 12, restaurantLabel, "ink")}

        {/* Delivery marker */}
        {d ? (
          <>
            <g transform={`translate(${d.x}, ${d.y})`}>
              <circle r="15" fill="#E63B2E" opacity="0.14" />
              <circle r="11.5" fill="#FFFDF8" stroke="#E63B2E" strokeWidth="2.6" />
              <circle r="4.2" fill="#E63B2E" />
            </g>
            {labelChip(d.x, d.y - 12, "Drop", "paper")}
          </>
        ) : null}

        {/* Rider marker */}
        {riderPoint ? (
          <motion.g
            initial={false}
            animate={{ x: riderPoint.x, y: riderPoint.y }}
            transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 70, damping: 18, mass: 0.7 }}
          >
            {!reduce ? (
              <motion.circle
                r="12"
                fill="none"
                stroke="#E63B2E"
                strokeWidth="2"
                initial={{ scale: 1, opacity: 0.55 }}
                animate={{ scale: [1, 2.1], opacity: [0.55, 0] }}
                transition={{ duration: 1.9, repeat: Infinity, ease: "easeOut" }}
              />
            ) : null}
            <circle r="12.5" fill="#E63B2E" stroke="#FFFDF8" strokeWidth="3" />
            <g stroke="#FFFDF8" strokeWidth="1.5" strokeLinecap="round" fill="none">
              <circle cx="-4.2" cy="3.2" r="1.9" />
              <circle cx="4.2" cy="3.2" r="1.9" />
              <path d="M-4.2 3.2h3.4l1.8-5.2h-2.6M-0.8 3.2h3" />
            </g>
          </motion.g>
        ) : null}

        {/* Compass + scale */}
        <g transform={`translate(${MAP_W - 44}, 34)`}>
          <circle r="17" fill="#FFFDF8" opacity="0.9" />
          <circle r="17" fill="none" stroke="#E2D7C6" />
          <path d="M0 -9 4 3 0 1 -4 3 0 -9Z" fill="#E63B2E" />
          <text x="0" y="-11" textAnchor="middle" fontSize="6.5" fontFamily="JetBrains Mono Variable, monospace" fill="#6F6558" fontWeight={700}>
            N
          </text>
        </g>
        <g transform={`translate(22, ${MAP_H - 22})`}>
          <path d="M0 0h58" stroke="#6F6558" strokeWidth="2" />
          <path d="M0 -4v8M58 -4v8" stroke="#6F6558" strokeWidth="2" />
          <text x="64" y="3.5" fontSize="8.5" fontFamily="JetBrains Mono Variable, monospace" fill="#6F6558" letterSpacing="0.08em">
            2 KM
          </text>
        </g>
      </svg>
    </div>
  );
}
