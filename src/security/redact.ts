const SENSITIVE_KEY_RE = /^(authorization|client_secret|auth_pin|pin|password|secret|token|refresh_token|access_token)$/i;

const SECRET_PATTERNS: Array<{ re: RegExp; replacement: string }> = [
  { re: /\bBearer\s+[A-Za-z0-9._\-~+/=]+\b/gi, replacement: "Bearer [REDACTED]" },
  { re: /\bat_[A-Za-z0-9]+\b/g, replacement: "at_[REDACTED]" },
  { re: /\brt_[A-Za-z0-9]+\b/g, replacement: "rt_[REDACTED]" },
  { re: /\bgmcp_admin_[A-Za-z0-9]+\b/g, replacement: "gmcp_admin_[REDACTED]" },
  { re: /\bsec_[A-Za-z0-9]+\b/g, replacement: "sec_[REDACTED]" },
  { re: /\bgmcp-pin-[A-Za-z0-9]+\b/g, replacement: "gmcp-pin-[REDACTED]" },
];

export function redactString(value: string): string {
  let out = value;
  for (const { re, replacement } of SECRET_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[REDACTED_DEPTH]";
  if (typeof value === "string") return redactString(value);
  if (value === null || value === undefined) return value;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}
