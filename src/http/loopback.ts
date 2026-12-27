const PROXY_HEADER_NAMES = new Set([
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
  "cf-connecting-ip",
  "x-real-ip",
  "true-client-ip",
]);

/** Returns true when a request carries reverse-proxy or Tailscale identity headers. */
export function hasProxyHeaders(req: Request): boolean {
  for (const [key] of req.headers) {
    const k = key.toLowerCase();
    if (PROXY_HEADER_NAMES.has(k)) return true;
    if (k.startsWith("tailscale-user-")) return true;
  }
  return false;
}

/** Returns true only for direct loopback requests with zero proxy/Tailscale headers. */
export function isDirectLoopback(req: Request): boolean {
  if (hasProxyHeaders(req)) return false;
  const hostHeader = req.headers.get("host");
  if (!hostHeader) return false;
  const host = hostHeader.trim().toLowerCase();
  // Handle bracketed IPv6 with optional port: [::1]:8788
  if (host.startsWith("[")) {
    const m = host.match(/^\[([^\]]+)\](?::\d+)?$/);
    return !!m && m[1] === "::1";
  }
  const name = host.replace(/:\d+$/, "");
  return name === "127.0.0.1" || name === "localhost" || name === "::1";
}
