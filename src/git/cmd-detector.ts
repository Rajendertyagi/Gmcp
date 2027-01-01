import type { GitOperationGroup } from "./types.ts";

export interface DetectedGitCommand {
  subcommand: string;
  group: GitOperationGroup;
  args: string[];
  raw: string;
  isForcePush: boolean;
  isDeleteBranch: boolean;
  mayAffectProtectedBranch?: boolean;
  /** True when the command switches HEAD to another branch (e.g. git switch / checkout / symbolic-ref HEAD) */
  switchesBranch?: boolean;
  remoteName?: string;
  targetBranch?: string;
  cwdOverride?: string;
}

export interface ParsedPushRefspec {
  isForcePush: boolean;
  isDeleteBranch: boolean;
  isWildcard: boolean;
  isMatching: boolean;
  targetBranch?: string;
}

export interface UninspectableShellCommand {
  raw: string;
  reason: string;
}

export interface ShellGitInspectionResult {
  commands: DetectedGitCommand[];
  uninspectable: UninspectableShellCommand[];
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

const ENV_VALUE_FLAGS = new Set(["-u", "--unset", "-C", "--chdir"]);
const ENV_SHORT_VALUE_FLAGS = new Set(["u", "C"]);
const EXEC_VALUE_FLAGS = new Set(["-a"]);

function expandEnvSplitPayload(
  payload: string | undefined,
  rest: string[],
): { segments: string[][] } | { uninspectableReason: string } {
  if (!payload || !payload.trim()) {
    return {
      uninspectableReason:
        "env -S/--split-string invocation is missing a readable payload and cannot be safely verified under runCmdGitPolicyMode=enforce.",
    };
  }
  const innerSegments = splitShellIntoSegments(payload);
  if (innerSegments.length === 0) {
    return {
      uninspectableReason:
        "env -S/--split-string payload could not be parsed and cannot be safely verified under runCmdGitPolicyMode=enforce.",
    };
  }
  const last = innerSegments[innerSegments.length - 1]!;
  if (rest.length > 0) {
    innerSegments[innerSegments.length - 1] = [...last, ...rest];
  }
  // Re-prefix "env" onto the first expanded segment so leading env flags/assignments
  // inside the -S payload (e.g. `env -S "-i bash -c ..."`) continue through wrapper
  // stripping and shell unwrapping cleanly.
  innerSegments[0] = ["env", ...innerSegments[0]!];
  return { segments: innerSegments };
}

/**
 * Inspect a short-flag cluster for `env` (e.g. `-iS`, `-vS`, `-iu`, `-uHOME`).
 * Returns either an extracted `-S` split-string payload, or the number of tokens
 * consumed by the flag cluster (1, or 2 if a trailing value-taking short option
 * like `u`/`C` consumes the next token).
 */
function parseEnvShortFlagCluster(
  arg: string,
  nextToken: string | undefined,
): { splitPayload: string | undefined; consumedTokens: number } | { consumedTokens: number } {
  for (let j = 1; j < arg.length; j++) {
    const ch = arg[j]!;
    if (ch === "S") {
      if (j + 1 < arg.length) {
        return { splitPayload: arg.slice(j + 1), consumedTokens: 1 };
      }
      return { splitPayload: nextToken, consumedTokens: 2 };
    }
    if (ENV_SHORT_VALUE_FLAGS.has(ch)) {
      // Remaining chars in the cluster are the option value; otherwise it consumes nextToken.
      return { consumedTokens: j + 1 < arg.length ? 1 : 2 };
    }
  }
  return { consumedTokens: 1 };
}

/**
 * Detect `env -S <string>` / `env --split-string=<string>` (including bundled short flags
 * like `-iS` or `-vS`) and expand the split-string payload into segments so nested shells
 * or git commands inside `-S` can never be skipped.
 */
function extractEnvSplitString(
  tokens: readonly string[],
): { segments: string[][] } | { uninspectableReason: string } | null {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok === "&" || tok === "." || isEnvAssignment(tok)) {
      idx++;
      continue;
    }
    const bin = normalizeBinaryName(tok);
    if (!WRAPPER_BINARIES.has(bin)) return null;
    idx++;
    if (bin === "env") {
      while (idx < tokens.length) {
        const arg = tokens[idx]!;
        if (arg === "--") {
          idx++;
          break;
        }
        if (arg === "--split-string") {
          return expandEnvSplitPayload(tokens[idx + 1], tokens.slice(idx + 2));
        }
        if (arg.startsWith("--split-string=")) {
          return expandEnvSplitPayload(arg.slice("--split-string=".length), tokens.slice(idx + 1));
        }
        if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
          const parsed = parseEnvShortFlagCluster(arg, tokens[idx + 1]);
          if ("splitPayload" in parsed) {
            return expandEnvSplitPayload(parsed.splitPayload, tokens.slice(idx + parsed.consumedTokens));
          }
          idx += parsed.consumedTokens;
          continue;
        }
        if (isEnvAssignment(arg)) {
          idx++;
          continue;
        }
        if (ENV_VALUE_FLAGS.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith("-") && arg.length > 1) {
          idx++;
          continue;
        }
        break;
      }
    } else if (bin === "command" || bin === "exec" || bin === "time") {
      while (idx < tokens.length) {
        const arg = tokens[idx]!;
        if (arg === "--") {
          idx++;
          break;
        }
        if (bin === "exec" && EXEC_VALUE_FLAGS.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith("-") && arg.length > 1) {
          idx++;
          continue;
        }
        break;
      }
    }
  }
  return null;
}

/**
 * Strip leading PowerShell call operator `&`, `.`, env assignments, and transparent wrappers
 * (`env`, `command`, `exec`, `nohup`, `time`) including wrapper flags so both shell unwrapping
 * and git classification see the real target binary.
 */
function stripLeadingWrappers(tokens: readonly string[]): string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok === "&" || tok === "." || isEnvAssignment(tok)) {
      idx++;
      continue;
    }
    const bin = normalizeBinaryName(tok);
    if (!WRAPPER_BINARIES.has(bin)) break;
    idx++;
    if (bin === "env") {
      while (idx < tokens.length) {
        const arg = tokens[idx]!;
        if (arg === "--") {
          idx++;
          break;
        }
        if (isEnvAssignment(arg)) {
          idx++;
          continue;
        }
        if (ENV_VALUE_FLAGS.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
          const parsed = parseEnvShortFlagCluster(arg, tokens[idx + 1]);
          idx += parsed.consumedTokens;
          continue;
        }
        if (arg.startsWith("-") && arg.length > 1) {
          idx++;
          continue;
        }
        break;
      }
    } else if (bin === "command" || bin === "exec" || bin === "time") {
      while (idx < tokens.length) {
        const arg = tokens[idx]!;
        if (arg === "--") {
          idx++;
          break;
        }
        if (bin === "exec" && EXEC_VALUE_FLAGS.has(arg)) {
          idx += 2;
          continue;
        }
        if (arg.startsWith("-") && arg.length > 1) {
          idx++;
          continue;
        }
        break;
      }
    }
  }
  return tokens.slice(idx);
}

/**
 * If an argv array invokes a shell wrapper (e.g. `pwsh -Command "..."`, `sh -c "..."`,
 * or `env bash -c "..."`), extract the inner shell command string so chained commands inside
 * it are analyzed.
 */
function extractWrappedShellCommand(argv: readonly string[]): string | null {
  const stripped = stripLeadingWrappers(argv);
  if (stripped.length < 2) return null;
  const bin = normalizeBinaryName(stripped[0]!);
  if (!SHELL_BINARIES.has(bin)) return null;

  for (let i = 1; i < stripped.length - 1; i++) {
    const flag = stripped[i]!.toLowerCase();
    if (
      flag === "-c" ||
      flag === "-lc" ||
      flag === "/c" ||
      flag === "/k" ||
      flag === "-command" ||
      flag === "-cmd"
    ) {
      return stripped.slice(i + 1).join(" ");
    }
  }
  return null;
}

function hasShortFlag(token: string, flagChar: string): boolean {
  if (!token.startsWith("-") || token.startsWith("--") || token.length < 2) return false;
  return token.slice(1).includes(flagChar);
}

export function parsePushRefspec(refspec: string): ParsedPushRefspec {
  const cleaned = refspec.trim();
  if (!cleaned) {
    return { isForcePush: false, isDeleteBranch: false, isWildcard: false, isMatching: false };
  }
  const isForcePush = cleaned.startsWith("+");
  const withoutPlus = isForcePush ? cleaned.slice(1) : cleaned;
  const isMatching = withoutPlus === ":";
  const isDeleteBranch = !isMatching && withoutPlus.startsWith(":") && withoutPlus.length > 1;
  const isWildcard = withoutPlus.includes("*");
  const colonIdx = withoutPlus.indexOf(":");
  const dest = colonIdx >= 0 ? withoutPlus.slice(colonIdx + 1) : withoutPlus;
  const stripped = dest.replace(/^\+/, "").trim();
  // Symbolic HEAD / @ targets depend on the currently checked-out branch, so omit targetBranch
  // to ensure callers resolve the real checked-out branch and record it for branch-drift checks.
  const isSymbolicHead = stripped.toUpperCase() === "HEAD" || stripped === "@";
  return {
    isForcePush,
    isDeleteBranch,
    isWildcard,
    isMatching,
    ...(stripped && !isSymbolicHead ? { targetBranch: stripped } : {}),
  };
}

function isTruthyGitBool(val: string): boolean {
  const v = val.trim().toLowerCase();
  return v === "true" || v === "yes" || v === "on" || v === "1" || v === "";
}

function analyzePush(
  subArgs: string[],
  raw: string,
  cwdOverride?: string,
  configOverrides: Array<{ key: string; value: string }> = [],
): DetectedGitCommand[] {
  let isForcePush = false;
  let isDeleteBranch = false;
  let isBulkPush = false;
  let hasExplicitRepo = false;
  let explicitRemoteName: string | undefined;
  const positionals: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < subArgs.length; i++) {
    const tok = subArgs[i]!;
    if (!afterDoubleDash && tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith("-")) {
      if (tok === "--repo") {
        hasExplicitRepo = true;
        explicitRemoteName = subArgs[i + 1];
      } else if (tok.startsWith("--repo=")) {
        hasExplicitRepo = true;
        explicitRemoteName = tok.slice("--repo=".length) || undefined;
      }
      if (tok === "--all" || tok === "--branches") {
        isBulkPush = true;
      }
      if (tok === "--mirror") {
        isBulkPush = true;
        isForcePush = true;
        isDeleteBranch = true;
      }
      if (tok === "--prune") {
        isBulkPush = true;
        isDeleteBranch = true;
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

  const remoteName = hasExplicitRepo ? explicitRemoteName : positionals[0];
  // Positionals: [remote, ...refspecs], unless --repo was explicitly provided
  const explicitRefspecs = hasExplicitRepo ? positionals : positionals.slice(1);
  const effectiveRefspecs = [...explicitRefspecs];

  // Honor inline `git -c ... push` config overrides
  if (explicitRefspecs.length === 0 && configOverrides.length > 0) {
    for (const cfg of configOverrides) {
      const key = cfg.key.toLowerCase();
      if (key === "push.default" && cfg.value.trim().toLowerCase() === "matching") {
        isBulkPush = true;
      }
      const remoteMatch = /^remote\.(.+)\.(mirror|push)$/i.exec(cfg.key);
      if (remoteMatch) {
        const cfgRemote = remoteMatch[1]!;
        const prop = remoteMatch[2]!.toLowerCase();
        if (!remoteName || cfgRemote === remoteName) {
          if (prop === "mirror" && isTruthyGitBool(cfg.value)) {
            isBulkPush = true;
            isForcePush = true;
            isDeleteBranch = true;
          } else if (prop === "push" && cfg.value.trim()) {
            effectiveRefspecs.push(cfg.value.trim());
          }
        }
      }
    }
  }

  if (effectiveRefspecs.length === 0) {
    return [
      {
        subcommand: "push",
        group: "push",
        args: ["push", ...subArgs],
        raw,
        isForcePush,
        isDeleteBranch,
        ...(isBulkPush ? { mayAffectProtectedBranch: true } : {}),
        ...(remoteName ? { remoteName } : {}),
        ...(cwdOverride ? { cwdOverride } : {}),
      },
    ];
  }

  return effectiveRefspecs.map((refspec) => {
    const parsed = parsePushRefspec(refspec);
    const refIsForce = isForcePush || parsed.isForcePush;
    const refIsDelete = isDeleteBranch || parsed.isDeleteBranch;
    const mayAffectProtected = isBulkPush || parsed.isWildcard || parsed.isMatching;
    return {
      subcommand: "push",
      group: "push",
      args: ["push", ...subArgs],
      raw,
      isForcePush: refIsForce,
      isDeleteBranch: refIsDelete,
      ...(mayAffectProtected ? { mayAffectProtectedBranch: true } : {}),
      ...(remoteName ? { remoteName } : {}),
      ...(parsed.targetBranch && !parsed.isWildcard ? { targetBranch: parsed.targetBranch } : {}),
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
  let isMove = false;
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
      if (tok === "--move" || hasShortFlag(tok, "m") || hasShortFlag(tok, "M")) {
        isMove = true;
        isMutating = true;
      }
      if (
        tok === "--copy" ||
        tok === "--force" ||
        tok === "--unset-upstream" ||
        tok === "--edit-description" ||
        tok === "--set-upstream-to" ||
        tok.startsWith("--set-upstream-to=") ||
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
  const moveTarget = isMove && positionals.length > 0 ? positionals[positionals.length - 1] : undefined;
  const targetBranch = moveTarget ?? positionals[0];
  return [
    {
      subcommand: "branch",
      group: isReadOnlyListing ? "read" : "localBranch",
      args: ["branch", ...subArgs],
      raw,
      isForcePush: false,
      isDeleteBranch: false,
      ...(moveTarget ? { switchesBranch: true } : {}),
      ...(targetBranch ? { targetBranch } : {}),
      ...(cwdOverride ? { cwdOverride } : {}),
    },
  ];
}

const GIT_SWITCH_OTHER_VALUE_FLAGS = new Set(["--conflict", "--pathspec-from-file"]);

function analyzeBranchSwitch(
  subcommand: "switch" | "checkout",
  subArgs: string[],
  raw: string,
  cwdOverride?: string,
): DetectedGitCommand[] {
  let createdBranch: string | undefined;
  let isDetach = false;
  let sawDoubleDash = false;
  let sawPrevBranchDash = false;
  const positionalsBeforeDoubleDash: string[] = [];

  for (let i = 0; i < subArgs.length; i++) {
    const tok = subArgs[i]!;
    if (tok === "--") {
      sawDoubleDash = true;
      break;
    }
    if (tok === "-") {
      sawPrevBranchDash = true;
      continue;
    }
    if (tok.startsWith("-")) {
      if (tok === "-d" || tok === "--detach") {
        isDetach = true;
        continue;
      }
      if (subcommand === "switch") {
        if (tok === "-c" || tok === "-C" || tok === "--create" || tok === "--force-create" || tok === "--orphan") {
          createdBranch = subArgs[i + 1];
          i++;
          continue;
        }
        if (tok.startsWith("--create=") || tok.startsWith("--force-create=") || tok.startsWith("--orphan=")) {
          createdBranch = tok.slice(tok.indexOf("=") + 1) || undefined;
          continue;
        }
        if ((tok.startsWith("-c") || tok.startsWith("-C")) && tok.length > 2) {
          createdBranch = tok.slice(2);
          continue;
        }
      } else {
        if (tok === "-b" || tok === "-B" || tok === "--orphan") {
          createdBranch = subArgs[i + 1];
          i++;
          continue;
        }
        if (tok.startsWith("--orphan=")) {
          createdBranch = tok.slice("--orphan=".length) || undefined;
          continue;
        }
        if ((tok.startsWith("-b") || tok.startsWith("-B")) && tok.length > 2) {
          createdBranch = tok.slice(2);
          continue;
        }
      }
      if (GIT_SWITCH_OTHER_VALUE_FLAGS.has(tok)) {
        i++;
      }
      continue;
    }
    positionalsBeforeDoubleDash.push(tok);
  }

  // `git checkout -- <path>` or `git checkout <tree-ish> -- <path>` restores files without switching HEAD.
  const isFileCheckoutOnly = subcommand === "checkout" && sawDoubleDash && !createdBranch;
  const switchesBranch =
    !isFileCheckoutOnly &&
    (Boolean(createdBranch) || sawPrevBranchDash || isDetach || positionalsBeforeDoubleDash.length > 0);

  const rawTarget = createdBranch ?? (sawPrevBranchDash || isDetach ? undefined : positionalsBeforeDoubleDash[0]);
  const isSymbolicOrRelative =
    !rawTarget || rawTarget === "-" || rawTarget.startsWith("@") || rawTarget.toUpperCase() === "HEAD";

  return [
    {
      subcommand,
      group: "localBranch",
      args: [subcommand, ...subArgs],
      raw,
      isForcePush: false,
      isDeleteBranch: false,
      ...(switchesBranch ? { switchesBranch: true } : {}),
      ...(switchesBranch && !isSymbolicOrRelative && rawTarget ? { targetBranch: rawTarget } : {}),
      ...(cwdOverride ? { cwdOverride } : {}),
    },
  ];
}

function analyzeSymbolicRef(
  subArgs: string[],
  raw: string,
  cwdOverride?: string,
): DetectedGitCommand[] {
  let isDelete = false;
  const positionals: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < subArgs.length; i++) {
    const tok = subArgs[i]!;
    if (!afterDoubleDash && tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith("-")) {
      if (tok === "-d" || tok === "--delete") {
        isDelete = true;
        continue;
      }
      if (tok === "-m") {
        i++;
        continue;
      }
      continue;
    }
    positionals.push(tok);
  }

  const symName = positionals[0];
  const isHeadTarget = symName?.toUpperCase() === "HEAD";

  if (isDelete) {
    return [
      {
        subcommand: "symbolic-ref",
        group: "localBranch",
        args: ["symbolic-ref", ...subArgs],
        raw,
        isForcePush: false,
        isDeleteBranch: false,
        ...(isHeadTarget || !symName ? { switchesBranch: true } : {}),
        ...(cwdOverride ? { cwdOverride } : {}),
      },
    ];
  }

  if (positionals.length <= 1) {
    return [
      {
        subcommand: "symbolic-ref",
        group: "read",
        args: ["symbolic-ref", ...subArgs],
        raw,
        isForcePush: false,
        isDeleteBranch: false,
        ...(cwdOverride ? { cwdOverride } : {}),
      },
    ];
  }

  const rawRef = positionals[1]!;
  const normalizedTarget = rawRef.startsWith("refs/heads/")
    ? rawRef.slice("refs/heads/".length)
    : rawRef.startsWith("refs/")
      ? undefined
      : rawRef;

  return [
    {
      subcommand: "symbolic-ref",
      group: "localBranch",
      args: ["symbolic-ref", ...subArgs],
      raw,
      isForcePush: false,
      isDeleteBranch: false,
      ...(isHeadTarget ? { switchesBranch: true } : {}),
      ...(isHeadTarget && normalizedTarget ? { targetBranch: normalizedTarget } : {}),
      ...(cwdOverride ? { cwdOverride } : {}),
    },
  ];
}

function classifyGitSegment(tokens: string[]): DetectedGitCommand[] {
  const gitTokens = stripLeadingWrappers(tokens);
  if (gitTokens.length === 0) return [];
  if (normalizeBinaryName(gitTokens[0]!) !== "git") return [];
  const raw = gitTokens.join(" ");

  // Parse git global flags before subcommand
  let i = 1;
  let cwdOverride: string | undefined;
  const configOverrides: Array<{ key: string; value: string }> = [];
  let subcommand: string | null = null;

  const recordConfigPair = (pair: string | undefined) => {
    if (!pair) return;
    const eqIdx = pair.indexOf("=");
    if (eqIdx >= 0) {
      configOverrides.push({ key: pair.slice(0, eqIdx).trim(), value: pair.slice(eqIdx + 1) });
    } else {
      configOverrides.push({ key: pair.trim(), value: "true" });
    }
  };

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
    if (tok === "-c") {
      recordConfigPair(gitTokens[i + 1]);
      i += 2;
      continue;
    }
    if (tok.startsWith("-c") && tok.length > 2) {
      recordConfigPair(tok.slice(2));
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
    return analyzePush(subArgs, raw, cwdOverride, configOverrides);
  }

  if (subcommand === "branch") {
    return analyzeBranch(subArgs, raw, cwdOverride);
  }

  if (subcommand === "switch" || subcommand === "checkout") {
    return analyzeBranchSwitch(subcommand, subArgs, raw, cwdOverride);
  }

  if (subcommand === "symbolic-ref") {
    return analyzeSymbolicRef(subArgs, raw, cwdOverride);
  }

  if (subcommand === "update-ref") {
    const touchesHead = subArgs.some((a) => a === "--stdin" || a.toUpperCase() === "HEAD");
    return [
      {
        subcommand,
        group: "localBranch",
        args: [subcommand, ...subArgs],
        raw,
        isForcePush: false,
        isDeleteBranch: false,
        ...(touchesHead ? { switchesBranch: true } : {}),
        ...(cwdOverride ? { cwdOverride } : {}),
      },
    ];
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

/**
 * Inspect a shell command string or argv array, returning both detected Git commands
 * and any nested shell wrappers that exceeded the maximum unwrap depth and therefore
 * cannot be safely inspected.
 */
export function inspectGitCommandsInShell(
  cmdTextOrArgv: string | readonly string[],
): ShellGitInspectionResult {
  const queue: Array<{ segment: string[]; depth: number }> = [];
  if (typeof cmdTextOrArgv === "string") {
    for (const seg of splitShellIntoSegments(cmdTextOrArgv)) {
      queue.push({ segment: seg, depth: 0 });
    }
  } else if (cmdTextOrArgv.length > 0) {
    queue.push({ segment: [...cmdTextOrArgv], depth: 0 });
  }

  const commands: DetectedGitCommand[] = [];
  const uninspectable: UninspectableShellCommand[] = [];
  for (let idx = 0; idx < queue.length; idx++) {
    const { segment, depth } = queue[idx]!;
    const envSplit = extractEnvSplitString(segment);
    if (envSplit !== null) {
      if ("uninspectableReason" in envSplit) {
        uninspectable.push({
          raw: segment.join(" "),
          reason: envSplit.uninspectableReason,
        });
      } else if (depth < MAX_SHELL_UNWRAP_DEPTH) {
        for (const innerSeg of envSplit.segments) {
          queue.push({ segment: innerSeg, depth: depth + 1 });
        }
      } else {
        uninspectable.push({
          raw: segment.join(" "),
          reason: `Nested env -S invocation exceeded maximum inspection depth (${MAX_SHELL_UNWRAP_DEPTH}) and cannot be safely verified under runCmdGitPolicyMode=enforce.`,
        });
      }
      continue;
    }
    const wrapped = extractWrappedShellCommand(segment);
    if (wrapped !== null) {
      if (depth < MAX_SHELL_UNWRAP_DEPTH) {
        for (const innerSeg of splitShellIntoSegments(wrapped)) {
          queue.push({ segment: innerSeg, depth: depth + 1 });
        }
      } else {
        uninspectable.push({
          raw: segment.join(" "),
          reason: `Nested shell invocation exceeded maximum inspection depth (${MAX_SHELL_UNWRAP_DEPTH}) and cannot be safely verified under runCmdGitPolicyMode=enforce.`,
        });
      }
      continue;
    }
    commands.push(...classifyGitSegment(segment));
  }
  return { commands, uninspectable };
}

export function detectGitCommandsInShell(cmdTextOrArgv: string | readonly string[]): DetectedGitCommand[] {
  return inspectGitCommandsInShell(cmdTextOrArgv).commands;
}
