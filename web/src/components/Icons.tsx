import type { SVGProps } from "react";

export type IconName =
  | "bag"
  | "receipt"
  | "store"
  | "bike"
  | "map"
  | "sparkles"
  | "arrow-right"
  | "arrow-left"
  | "arrow-up-right"
  | "check"
  | "close"
  | "alert"
  | "info"
  | "clock"
  | "pin"
  | "chat"
  | "send"
  | "logout"
  | "menu"
  | "plus"
  | "minus"
  | "trash"
  | "play"
  | "stop"
  | "bolt"
  | "rain"
  | "shield"
  | "activity"
  | "users"
  | "layers"
  | "refresh"
  | "chevron-down"
  | "chevron-right"
  | "external"
  | "card"
  | "navigation"
  | "package"
  | "chef"
  | "flame"
  | "leaf"
  | "timer"
  | "wifi"
  | "wifi-off"
  | "eye"
  | "compass"
  | "route"
  | "home"
  | "dot";

const PATHS: Record<IconName, React.ReactNode> = {
  bag: (
    <>
      <path d="M5 8h14l-1 11.2a1.8 1.8 0 0 1-1.8 1.8H7.8A1.8 1.8 0 0 1 6 19.2L5 8Z" />
      <path d="M9 8V6.5a3 3 0 0 1 6 0V8" />
    </>
  ),
  receipt: (
    <>
      <path d="M6 3.5h12v17l-2.2-1.4-2 1.4-2-1.4-2 1.4-2-1.4L6 20.5v-17Z" />
      <path d="M9 8.5h6M9 12h6M9 15.5h3.5" />
    </>
  ),
  store: (
    <>
      <path d="M4 9.5 5.6 4.5h12.8L20 9.5" />
      <path d="M4 9.5a2.6 2.6 0 0 0 5.2 0 2.6 2.6 0 0 0 5.2 0 2.6 2.6 0 0 0 5.2 0" />
      <path d="M5.5 12v8h13v-8" />
      <path d="M10 20v-5h4v5" />
    </>
  ),
  bike: (
    <>
      <circle cx="5.5" cy="17" r="3.2" />
      <circle cx="18.5" cy="17" r="3.2" />
      <path d="M8.7 17h5.6l2.4-7.5h-3.2" />
      <path d="M13 9.5 10.5 6H8" />
      <path d="M16.7 9.5 18.5 17" />
      <path d="M6 9h4" />
    </>
  ),
  map: (
    <>
      <path d="M9 4.5 3.5 6.5v13L9 17.5l6 2 5.5-2v-13l-5.5 2-6-2Z" />
      <path d="M9 4.5v13M15 9.5v10" />
    </>
  ),
  sparkles: (
    <>
      <path d="M12 3.5 13.8 9l5.5 1.8-5.5 1.8L12 18l-1.8-5.4L4.7 10.8 10.2 9 12 3.5Z" />
      <path d="M19 16.5v3M17.5 18h3M5 4.5v2.5M3.75 5.75h2.5" />
    </>
  ),
  "arrow-right": <path d="M4.5 12h15M13.5 6l6 6-6 6" />,
  "arrow-left": <path d="M19.5 12h-15M10.5 6l-6 6 6 6" />,
  "arrow-up-right": <path d="M7 17 17 7M8.5 7H17v8.5" />,
  check: <path d="m4.5 12.5 5 5 10-11" />,
  close: <path d="M6 6l12 12M18 6 6 18" />,
  alert: (
    <>
      <path d="M12 4 2.8 19.5h18.4L12 4Z" />
      <path d="M12 10v4.5M12 17.2v.1" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5M12 7.8v.1" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
  pin: (
    <>
      <path d="M12 21s6.5-5.6 6.5-11a6.5 6.5 0 1 0-13 0C5.5 15.4 12 21 12 21Z" />
      <circle cx="12" cy="10" r="2.3" />
    </>
  ),
  chat: (
    <>
      <path d="M4 5.5h16v11H9l-5 4v-15Z" />
      <path d="M8 9.5h8M8 12.8h5" />
    </>
  ),
  send: <path d="M20.5 3.5 3.5 10.2l6.6 2.7 2.7 6.6 7.7-16Z" />,
  logout: (
    <>
      <path d="M9.5 4.5h-5v15h5" />
      <path d="M14 8l4 4-4 4M18 12H9" />
    </>
  ),
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  trash: (
    <>
      <path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l.8 12.5h9.4L17.5 7" />
      <path d="M10 11v5M14 11v5" />
    </>
  ),
  play: <path d="M7 4.5 19 12 7 19.5v-15Z" />,
  stop: <rect x="6" y="6" width="12" height="12" rx="1.5" />,
  bolt: <path d="M13 2.5 4.5 13.5H11l-1 8 8.5-11H12l1-8Z" />,
  rain: (
    <>
      <path d="M7 15.5a4 4 0 0 1-.4-8 5.5 5.5 0 0 1 10.6 1.2A3.4 3.4 0 0 1 17 15.5H7Z" />
      <path d="M8.5 18.5 7.8 21M12.5 18.5l-.7 2.5M16.5 18.5l-.7 2.5" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3 4.5 6v5.5c0 4.6 3.2 7.9 7.5 9.5 4.3-1.6 7.5-4.9 7.5-9.5V6L12 3Z" />
      <path d="m8.8 12 2.2 2.2 4.2-4.4" />
    </>
  ),
  activity: <path d="M3 12h4l2.5-7 5 14 2.5-7h4" />,
  users: (
    <>
      <circle cx="9" cy="8.5" r="3.2" />
      <path d="M3.5 20c.4-3.4 2.6-5.4 5.5-5.4s5.1 2 5.5 5.4" />
      <path d="M15.5 5.7a3.2 3.2 0 0 1 0 5.6M17.5 14.9c1.7.7 2.8 2.4 3 5.1" />
    </>
  ),
  layers: (
    <>
      <path d="M12 3.5 3.5 8 12 12.5 20.5 8 12 3.5Z" />
      <path d="m3.5 12 8.5 4.5 8.5-4.5M3.5 16l8.5 4.5 8.5-4.5" />
    </>
  ),
  refresh: (
    <>
      <path d="M20 11a8 8 0 0 0-14.5-4.5L4 8" />
      <path d="M4 4v4h4M4 13a8 8 0 0 0 14.5 4.5L20 16" />
      <path d="M20 20v-4h-4" />
    </>
  ),
  "chevron-down": <path d="m6 9.5 6 6 6-6" />,
  "chevron-right": <path d="m9.5 6 6 6-6 6" />,
  external: (
    <>
      <path d="M13 5h6v6M19 5l-8 8" />
      <path d="M10 6.5H5.5v12h12V14" />
    </>
  ),
  card: (
    <>
      <rect x="3" y="5.5" width="18" height="13" rx="2.2" />
      <path d="M3 10h18M7 14.5h3.5" />
    </>
  ),
  navigation: <path d="M12 3 5 20l7-4 7 4-7-17Z" />,
  package: (
    <>
      <path d="M12 3 4 7v10l8 4 8-4V7l-8-4Z" />
      <path d="M4 7l8 4 8-4M12 11v10M8 5l8 4" />
    </>
  ),
  chef: (
    <>
      <path d="M7 13.5a4 4 0 1 1 1.2-7.8 4.3 4.3 0 0 1 7.6 0A4 4 0 1 1 17 13.5H7Z" />
      <path d="M7.5 13.5v6h9v-6M7.5 16.5h9" />
    </>
  ),
  flame: (
    <>
      <path d="M12 21c3.6 0 6.2-2.4 6.2-5.8 0-2.6-1.6-4.5-3.2-6.2-.5 1.4-1.2 2.2-2.2 2.8.2-3.2-1.2-6.2-4-8.3.2 3.2-1.2 5.2-2.6 7.2-1 1.4-1.6 2.8-1.6 4.5C4.6 18.6 8.4 21 12 21Z" />
    </>
  ),
  leaf: (
    <>
      <path d="M5 19c0-8 5-14 15-14 0 10-6 15-14 15" />
      <path d="M5 19c3-5 6.5-8 11-10" />
    </>
  ),
  timer: (
    <>
      <circle cx="12" cy="13.5" r="7.5" />
      <path d="M12 9.5v4l2.5 1.8M9.5 3h5M12 3v3" />
    </>
  ),
  wifi: (
    <>
      <path d="M3.5 9.5a12.5 12.5 0 0 1 17 0M6.5 13a8 8 0 0 1 11 0M9.5 16.5a3.5 3.5 0 0 1 5 0" />
      <path d="M12 20v.1" />
    </>
  ),
  "wifi-off": (
    <>
      <path d="M3.5 9.5a12.5 12.5 0 0 1 4-2.6M10.5 6.2a12.4 12.4 0 0 1 10 3.3M6.5 13a8 8 0 0 1 3-1.9M13.5 11.4a8 8 0 0 1 4 1.6M9.5 16.5a3.5 3.5 0 0 1 5 0" />
      <path d="M4 4l16 16" />
    </>
  ),
  eye: (
    <>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  compass: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="m15.5 8.5-2 5-5 2 2-5 5-2Z" />
    </>
  ),
  route: (
    <>
      <circle cx="6" cy="18" r="2.2" />
      <circle cx="18" cy="6" r="2.2" />
      <path d="M8.2 18H14a3.5 3.5 0 0 0 0-7h-4a3.5 3.5 0 0 1 0-7h5.8" />
    </>
  ),
  home: (
    <>
      <path d="M4 11 12 4l8 7" />
      <path d="M6 9.5V20h12V9.5M10 20v-5h4v5" />
    </>
  ),
  dot: <circle cx="12" cy="12" r="3" fill="currentColor" stroke="none" />,
};

type IconProps = Omit<SVGProps<SVGSVGElement>, "name"> & { name: IconName; size?: number };

export function Icon({ name, size = 20, strokeWidth = 1.7, ...rest }: IconProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {PATHS[name]}
    </svg>
  );
}
