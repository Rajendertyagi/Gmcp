export const DEFAULT_BLOCKED_COMMAND_PATTERNS: string[] = [
  "\\b(diskpart|bcdedit|cipher\\s+/w)\\b",
  "\\bformat\\s+[a-z]:",
  "\\bshutdown\\s+(/[sr]|-[sr])",
  "\\brm\\s+-[a-z]*r[a-z]*f[a-z]*\\s+(/|~|\\$HOME|[a-z]:[/\\\\]?\\s*$)",
  "\\bRemove-Item\\b[^\\n]*-Recurse[^\\n]*([a-z]:[/\\\\]?[\"']?(\\s|$)|\\$env:USERPROFILE)",
];

export function checkBlockedCommand(
  cmdText: string,
  patterns: string[] = DEFAULT_BLOCKED_COMMAND_PATTERNS,
): { blocked: boolean; matched?: string } {
  const input = cmdText ?? "";
  if (!input.trim()) return { blocked: false };
  for (const pat of patterns) {
    if (!pat || !pat.trim()) continue;
    try {
      const re = new RegExp(pat, "i");
      if (re.test(input)) {
        return { blocked: true, matched: pat };
      }
    } catch {
      // Safely ignore invalid user-supplied regex patterns.
    }
  }
  return { blocked: false };
}
