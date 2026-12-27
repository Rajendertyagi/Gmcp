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

// Crisp anti-aliased 128x128 PNG rendered from the GMcp logo (zero runtime deps).
export const GMCP_ICON_PNG_BASE64 =
  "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";

const GMCP_ICON_PNG_BYTES = Uint8Array.from(Buffer.from(GMCP_ICON_PNG_BASE64, "base64"));
export const GMCP_ICON_PNG_DATA_URI = `data:image/png;base64,${GMCP_ICON_PNG_BASE64}`;

export function buildServerIcons(publicBaseUrl?: string) {
  const base = publicBaseUrl?.trim().replace(/\/+$/, "");
  if (base && base.startsWith("https://")) {
    return [
      {
        src: `${base}/icon.png`,
        mimeType: "image/png",
        sizes: ["128x128"],
      },
      {
        src: `${base}/icon.svg`,
        mimeType: "image/svg+xml",
        sizes: ["any"],
      },
    ];
  }
  return [
    {
      src: GMCP_ICON_PNG_DATA_URI,
      mimeType: "image/png",
      sizes: ["128x128"],
    },
  ];
}

export function serveBrandIconPng(): Response {
  return new Response(GMCP_ICON_PNG_BYTES, {
    status: 200,
    headers: {
      "content-type": "image/png",
      "cache-control": "public, max-age=86400",
    },
  });
}

export function serveBrandIconSvg(): Response {
  return new Response(GMCP_ICON_SVG, {
    status: 200,
    headers: {
      "content-type": "image/svg+xml; charset=utf-8",
      "cache-control": "public, max-age=86400",
    },
  });
}
