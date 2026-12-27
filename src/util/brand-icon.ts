export const GMCP_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128" role="img" aria-label="GMcp">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0f172a"/>
      <stop offset="100%" stop-color="#1e293b"/>
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#38bdf8"/>
      <stop offset="100%" stop-color="#6366f1"/>
    </linearGradient>
  </defs>
  <rect width="128" height="128" rx="28" fill="url(#bg)"/>
  <rect x="6" y="6" width="116" height="116" rx="22" fill="none" stroke="url(#accent)" stroke-opacity="0.35" stroke-width="3"/>
  <path d="M88 46a28 28 0 1 0 0 36V64H66" fill="none" stroke="url(#accent)" stroke-width="14" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="92" cy="40" r="8" fill="#38bdf8"/>
</svg>`;

export const GMCP_ICON_DATA_URI = `data:image/svg+xml;base64,${Buffer.from(GMCP_ICON_SVG, "utf-8").toString("base64")}`;

export const GMCP_SERVER_ICONS = [
  {
    src: GMCP_ICON_DATA_URI,
    mimeType: "image/svg+xml",
    sizes: ["any"],
  },
];

export function serveBrandIcon(): Response {
  return new Response(GMCP_ICON_SVG, {
    status: 200,
    headers: {
      "content-type": "image/svg+xml; charset=utf-8",
      "cache-control": "public, max-age=86400",
    },
  });
}
