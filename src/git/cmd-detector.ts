import type { GitOperationGroup } from "./types.ts";

export interface DetectedGitCommand {
  subcommand: string;
  group: GitOperationGroup;
  args: string[];
  raw: string;
  isForcePush: boolean;
  isDeleteBranch: boolean;
  targetBranch?: string;
  cwdOverride?: string;
}

const SHELL_BINARIES = new Set(["sh", "bash", "zsh", "dash", "cmd", "pwsh", "powershell"]);
const WRAPPER_BINARIES = new Set(["env", "command", "exec", "nohup", "time"]);

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
  "--attr-source",
]);

const GIT_READ_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "rev-list",
  "ls-files",
  "ls-tree",
  "ls-remote",
  "describe",
  "shortlog",
  "blame",
  "annotate",
  "grep",
  "cat-file",
  "merge-base",
  "name-rev",
  "for-each-ref",
  "show-ref",
  "symbolic-ref",
  "check-ignore",
  "check-attr",
  "version",
  "help",
  "var",
  "whatchanged",
  "count-objects",
  "fsck",
  "verify-commit",
  "verify-tag",
]);

const GIT_COMMIT_SUBCOMMANDS = new Set([
  "add",
  "commit",
  "rm",
  "mv",
  "restore",
  "reset",
  "revert",
  "cherry-pick",
  "am",
  "apply",
  "notes",
  "stage",
]);

const GIT_REMOTE_SYNC_SUBCOMMANDS = new Set(["fetch", "pull", "clone"]);

const GIT_PUSH_VALUE_FLAGS = new Set([
  "--repo",
  "--receive-pack",
  "--exec",
  "-o",
  "--push-option",
  "--recurse-submodules",
]);

const GIT_BRANCH_VALUE_FLAGS = new Set([
  "--sort",
  "--format",
  "--points-at",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--column",
  "--color",
  "--set-upstream-to",
  "-u",
  "--abbrev",
]);

function normalizeBinaryName(token: string): string {
  const cleaned = token.trim().replace(/^["']|["']$/g, "");
  const parts = cleaned.split(/[\\/]/);
  const base = (parts[parts.length - 1] ?? "").toLowerCase();
  return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

/**
 * Split a shell command string into individual command segments (token arrays),
 * respecting single quotes, double quotes, backslash escapes of shell metacharacters,
 * and command separators (`&&`, `||`, `;`, `|`, `&`, newlines, subshell parens/braces).
 */
function splitShellIntoSegments(input: string): string[][] {
  const segments: string[][] = [];
  let currentTokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  const flushToken = () => {
    if (inToken || current.length > 0) {
      currentTokens.push(current);
      current = "";
      inToken = false;
    }
  };

  const flushSegment = () => {
    flushToken();
    if (currentTokens.length > 0) {
      segments.push(currentTokens);
      currentTokens = [];
    }
  };

  const isEscapableOutsideQuote = (ch: string): boolean =>
    ch === " " ||
    ch === "\t" ||
    ch === ";" ||
    ch === "|" ||
    ch === "&" ||
    ch === '"' ||
    ch === "'" ||
    ch === "(" ||
    ch === ")" ||
    ch === "{" ||
    ch === "}" ||
    ch === "`" ||
    ch === "\n" ||
    ch === "\r";

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    const next = i + 1 < input.length ? input[i + 1] : "";

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === "\\" && (next === '"' || next === "\\" || next === "$" || next === "`")) {
        current += next;
        i++;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    // Outside quotes
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === "\\" && next && isEscapableOutsideQuote(next)) {
      if (next === "\n" || next === "\r") {
        // Line continuation
        if (next === "\r" && input[i + 2] === "\n") i += 2;
        else i++;
      } else {
        current += next;
        inToken = true;
        i++;
      }
      continue;
    }

    if (ch === "\r" || ch === "\n") {
      flushSegment();
      continue;
    }

    if (ch === ";") {
      flushSegment();
      continue;
    }

    if (ch === "|" && next === "|") {
      flushSegment();
      i++;
      continue;
    }

    if (ch === "|") {
      flushSegment();
      continue;
    }

    if (ch === "&" && next === "&") {
      flushSegment();
      i++;
      continue;
    }

    // Do not split redirections like `2>&1` or `<&0`
    if ((ch === ">" || ch === "<") && next === "&") {
      flushToken();
      current += ch + next;
      inToken = true;
      i++;
      continue;
    }

    if (ch === "&") {
      // Standalone `&` at start of segment is PowerShell call operator (`& git ...`);
      // otherwise it's a background command separator.
      if (currentTokens.length === 0 && !inToken && current.length === 0) {
        currentTokens.push("&");
      } else {
        flushSegment();
      }
      continue;
    }

    if (ch === "$" && next === "(") {
      // Subshell command substitution: flush current segment so inner command is parsed too.
      flushSegment();
      i++;
      continue;
    }

    if (ch === "(" || ch === ")" || ch === "{" || ch === "}" || ch === "`") {
      flushSegment();
      continue;
    }

    if (ch === " " || ch === "\t") {
      flushToken();
      continue;
    }

    current += ch;
    inToken = true;
  }

  flushSegment();
  return segments;
}

/**
 * If an argv array invokes a shell wrapper (e.g. `pwsh -Command "..."` or `sh -c "..."`),
 * extract the inner shell command string so chained commands inside it are analyzed.
 */
function extractWrappedShellCommand(argv: readonly string[]): string | null {
  if (argv.length < 2) return null;
  const bin = normalizeBinaryName(argv[0]!);
  if (!SHELL_BINARIES.has(bin)) return null;

  for (let i = 1; i < argv.length - 1; i++) {
    const flag = argv[i]!.toLowerCase();
    if (
      flag === "-c" ||
      flag === "-lc" ||
      flag === "/c" ||
      flag === "/k" ||
      flag === "-command" ||
      flag === "-cmd"
    ) {
      return argv.slice(i + 1).join(" ");
    }
  }
  return null;
}

function hasShortFlag(token: string, flagChar: string): boolean {
  if (!token.startsWith("-") || token.startsWith("--") || token.length < 2) return false;
  return token.slice(1).includes(flagChar);
}

function extractRefspecTargetBranch(refspec: string): string | undefined {
  const cleaned = refspec.trim();
  if (!cleaned) return undefined;
  const colonIdx = cleaned.indexOf(":");
  const dest = colonIdx >= 0 ? cleaned.slice(colonIdx + 1) : cleaned;
  const stripped = dest.replace(/^\+/, "").trim();
  return stripped || undefined;
}

function analyzePush(
  subArgs: string[],
  raw: string,
  cwdOverride?: string,
): DetectedGitCommand[] {
  let isForcePush = false;
  let isDeleteBranch = false;
  let hasExplicitRepo = false;
  const positionals: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < subArgs.length; i++) {
    const tok = subArgs[i]!;
    if (!afterDoubleDash && tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith("-")) {
      if (tok === "--repo" || tok.startsWith("--repo=")) {
        hasExplicitRepo = true;
      }
      if (
        tok === "--force" ||
        tok === "--force-with-lease" ||
        tok.startsWith("--force-with-lease=") ||
        tok === "--force-if-includes" ||
        hasShortFlag(tok, "f")
      ) {
        isForcePush = true;
      }
      if (tok === "--delete" || hasShortFlag(tok, "d")) {
        isDeleteBranch = true;
      }
      if (GIT_PUSH_VALUE_FLAGS.has(tok)) {
        i++;
      }
      continue;
    }
    positionals.push(tok);
  }

  // Positionals: [remote, ...refspecs], unless --repo was explicitly provided
  const refspecs = hasExplicitRepo ? positionals : positionals.slice(1);
  if (refspecs.length === 0) {
    return [
      {
        subcommand: "push",
        group: "push",
        args: ["push", ...subArgs],
        raw,
        isForcePush,
        isDeleteBranch,
        ...(cwdOverride ? { cwdOverride } : {}),
      },
    ];
  }

  return refspecs.map((refspec) => {
    const refIsForce = isForcePush || refspec.startsWith("+");
    const refIsDelete = isDeleteBranch || (refspec.startsWith(":") && refspec.length > 1);
    const targetBranch = extractRefspecTargetBranch(refspec);
    return {
      subcommand: "push",
      group: "push",
      args: ["push", ...subArgs],
      raw,
      isForcePush: refIsForce,
      isDeleteBranch: refIsDelete,
      ...(targetBranch ? { targetBranch } : {}),
      ...(cwdOverride ? { cwdOverride } : {}),
    };
  });
}

function analyzeBranch(
  subArgs: string[],
  raw: string,
  cwdOverride?: string,
): DetectedGitCommand[] {
  let isDelete = false;
  let isMutating = false;
  const positionals: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < subArgs.length; i++) {
    const tok = subArgs[i]!;
    if (!afterDoubleDash && tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith("-")) {
      if (tok === "--delete" || hasShortFlag(tok, "d") || hasShortFlag(tok, "D")) {
        isDelete = true;
      }
      if (
        tok === "--move" ||
        tok === "--copy" ||
        tok === "--force" ||
        tok === "--unset-upstream" ||
        tok === "--edit-description" ||
        tok === "--set-upstream-to" ||
        tok.startsWith("--set-upstream-to=") ||
        hasShortFlag(tok, "m") ||
        hasShortFlag(tok, "M") ||
        hasShortFlag(tok, "c") ||
        hasShortFlag(tok, "C") ||
        hasShortFlag(tok, "f") ||
        hasShortFlag(tok, "u")
      ) {
        isMutating = true;
      }
      if (GIT_BRANCH_VALUE_FLAGS.has(tok)) {
        i++;
      }
      continue;
    }
    positionals.push(tok);
  }

  if (isDelete) {
    if (positionals.length === 0) {
      return [
        {
          subcommand: "branch",
          group: "mergeAndDelete",
          args: ["branch", ...subArgs],
          raw,
          isForcePush: false,
          isDeleteBranch: true,
          ...(cwdOverride ? { cwdOverride } : {}),
        },
      ];
    }
    return positionals.map((branchName) => ({
      subcommand: "branch",
      group: "mergeAndDelete",
      args: ["branch", ...subArgs],
      raw,
      isForcePush: false,
      isDeleteBranch: true,
      targetBranch: branchName,
      ...(cwdOverride ? { cwdOverride } : {}),
    }));
  }

  const isReadOnlyListing = !isMutating && positionals.length === 0;
  return [
    {
      subcommand: "branch",
      group: isReadOnlyListing ? "read" : "localBranch",
      args: ["branch", ...subArgs],
      raw,
      isForcePush: false,
      isDeleteBranch: false,
      ...(positionals[0] ? { targetBranch: positionals[0] } : {}),
      ...(cwdOverride ? { cwdOverride } : {}),
    },
  ];
}

function classifyGitSegment(tokens: string[]): DetectedGitCommand[] {
  let idx = 0;

  // Skip leading PowerShell call operator `&`, env assignments, and simple wrappers (`env`, `command`, etc.)
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok === "&" || tok === "." || isEnvAssignment(tok)) {
      idx++;
      continue;
    }
    const bin = normalizeBinaryName(tok);
    if (WRAPPER_BINARIES.has(bin)) {
      idx++;
      continue;
    }
    break;
  }

  if (idx >= tokens.length) return [];
  if (normalizeBinaryName(tokens[idx]!) !== "git") return [];

  const gitTokens = tokens.slice(idx);
  const raw = gitTokens.join(" ");

  // Parse git global flags before subcommand
  let i = 1;
  let cwdOverride: string | undefined;
  let subcommand: string | null = null;

  while (i < gitTokens.length) {
    const tok = gitTokens[i]!;
    if (!tok.startsWith("-")) {
      subcommand = tok.toLowerCase();
      i++;
      break;
    }
    if (tok === "--") {
      i++;
      break;
    }
    if (tok === "-C") {
      cwdOverride = gitTokens[i + 1];
      i += 2;
      continue;
    }
    if (tok.startsWith("-C") && tok.length > 2) {
      cwdOverride = tok.slice(2);
      i++;
      continue;
    }
    if (tok.startsWith("-c") && tok.length > 2) {
      i++;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
      i += 2;
      continue;
    }
    // Single-token flag (including `--key=val`, `--no-pager`, `--version`, etc.)
    i++;
  }

  if (!subcommand) {
    // e.g. `git --version` or `git --help`
    return [
      {
        subcommand: "version",
        group: "read",
        args: gitTokens.slice(1),
        raw,
        isForcePush: false,
        isDeleteBranch: false,
        ...(cwdOverride ? { cwdOverride } : {}),
      },
    ];
  }

  const subArgs = gitTokens.slice(i);

  if (subcommand === "push") {
    return analyzePush(subArgs, raw, cwdOverride);
  }

  if (subcommand === "branch") {
    return analyzeBranch(subArgs, raw, cwdOverride);
  }

  if (subcommand === "merge" || subcommand === "rebase") {
    return [
      {
        subcommand,
        group: "mergeAndDelete",
        args: [subcommand, ...subArgs],
        raw,
        isForcePush: false,
        isDeleteBranch: false,
        ...(cwdOverride ? { cwdOverride } : {}),
      },
    ];
  }

  if (GIT_READ_SUBCOMMANDS.has(subcommand)) {
    return [
      {
        subcommand,
        group: "read",
        args: [subcommand, ...subArgs],
        raw,
        isForcePush: false,
        isDeleteBranch: false,
        ...(cwdOverride ? { cwdOverride } : {}),
      },
    ];
  }

  if (subcommand === "stash") {
    const first = subArgs.find((a) => !a.startsWith("-"))?.toLowerCase();
    const isRead = first === "list" || first === "show";
    return [
      {
        subcommand,
        group: isRead ? "read" : "localBranch",
        args: [subcommand, ...subArgs],
        raw,
        isForcePush: false,
        isDeleteBranch: false,
        ...(cwdOverride ? { cwdOverride } : {}),
      },
    ];
  }

  if (subcommand === "remote") {
    const first = subArgs.find((a) => !a.startsWith("-"))?.toLowerCase();
    const isRead = !first || first === "show" || first === "get-url";
    return [
      {
        subcommand,
        group: isRead ? "read" : "localBranch",
        args: [subcommand, ...subArgs],
        raw,
        isForcePush: false,
        isDeleteBranch: false,
        ...(cwdOverride ? { cwdOverride } : {}),
      },
    ];
  }

  if (subcommand === "worktree") {
    const first = subArgs.find((a) => !a.startsWith("-"))?.toLowerCase();
    const isRead = first === "list";
    return [
      {
        subcommand,
        group: isRead ? "read" : "localBranch",
        args: [subcommand, ...subArgs],
        raw,
        isForcePush: false,
        isDeleteBranch: false,
        ...(cwdOverride ? { cwdOverride } : {}),
      },
    ];
  }

  if (subcommand === "tag") {
    const hasMutating = subArgs.some(
      (a) =>
        a === "-d" ||
        a === "--delete" ||
        a === "-a" ||
        a === "--annotate" ||
        a === "-s" ||
        a === "--sign" ||
        a === "-f" ||
        a === "--force" ||
        a === "-m",
    );
    const hasList = subArgs.some((a) => a === "-l" || a === "--list");
    const positionals = subArgs.filter((a) => !a.startsWith("-"));
    const isRead = !hasMutating && (hasList || positionals.length === 0);
    return [
      {
        subcommand,
        group: isRead ? "read" : "localBranch",
        args: [subcommand, ...subArgs],
        raw,
        isForcePush: false,
        isDeleteBranch: false,
        ...(cwdOverride ? { cwdOverride } : {}),
      },
    ];
  }

  if (subcommand === "config") {
    const isRead = subArgs.some(
      (a) =>
        a === "--get" ||
        a === "--get-all" ||
        a === "--get-regexp" ||
        a === "--list" ||
        a === "-l" ||
        a === "--show-origin",
    );
    return [
      {
        subcommand,
        group: isRead ? "read" : "localBranch",
        args: [subcommand, ...subArgs],
        raw,
        isForcePush: false,
        isDeleteBranch: false,
        ...(cwdOverride ? { cwdOverride } : {}),
      },
    ];
  }

  if (subcommand === "reflog") {
    const first = subArgs.find((a) => !a.startsWith("-"))?.toLowerCase();
    const isMutating = first === "expire" || first === "delete";
    return [
      {
        subcommand,
        group: isMutating ? "localBranch" : "read",
        args: [subcommand, ...subArgs],
        raw,
        isForcePush: false,
        isDeleteBranch: false,
        ...(cwdOverride ? { cwdOverride } : {}),
      },
    ];
  }

  if (GIT_COMMIT_SUBCOMMANDS.has(subcommand)) {
    return [
      {
        subcommand,
        group: "commit",
        args: [subcommand, ...subArgs],
        raw,
        isForcePush: false,
        isDeleteBranch: false,
        ...(cwdOverride ? { cwdOverride } : {}),
      },
    ];
  }

  if (GIT_REMOTE_SYNC_SUBCOMMANDS.has(subcommand)) {
    return [
      {
        subcommand,
        group: "remoteSync",
        args: [subcommand, ...subArgs],
        raw,
        isForcePush: false,
        isDeleteBranch: false,
        ...(cwdOverride ? { cwdOverride } : {}),
      },
    ];
  }

  return [
    {
      subcommand,
      group: "localBranch",
      args: [subcommand, ...subArgs],
      raw,
      isForcePush: false,
      isDeleteBranch: false,
      ...(cwdOverride ? { cwdOverride } : {}),
    },
  ];
}

/**
 * Pure best-effort detector for git invocations inside shell command strings or argv arrays.
 * Parses chained commands (`&&`, `||`, `;`, `|`, newlines), quoted arguments, and global git flags,
 * mapping each detected git subcommand to the same `GitOperationGroup` and flags used by `evaluateGitPolicy()`.
 */
const MAX_SHELL_UNWRAP_DEPTH = 3;

export function detectGitCommandsInShell(cmdTextOrArgv: string | readonly string[]): DetectedGitCommand[] {
  const queue: Array<{ segment: string[]; depth: number }> = [];
  if (typeof cmdTextOrArgv === "string") {
    for (const seg of splitShellIntoSegments(cmdTextOrArgv)) {
      queue.push({ segment: seg, depth: 0 });
    }
  } else if (cmdTextOrArgv.length > 0) {
    queue.push({ segment: [...cmdTextOrArgv], depth: 0 });
  }

  const detected: DetectedGitCommand[] = [];
  for (let idx = 0; idx < queue.length; idx++) {
    const { segment, depth } = queue[idx]!;
    if (depth < MAX_SHELL_UNWRAP_DEPTH) {
      const wrapped = extractWrappedShellCommand(segment);
      if (wrapped !== null) {
        for (const innerSeg of splitShellIntoSegments(wrapped)) {
          queue.push({ segment: innerSeg, depth: depth + 1 });
        }
        continue;
      }
    }
    detected.push(...classifyGitSegment(segment));
  }
  return detected;
}
