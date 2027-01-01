import { useEffect, useState } from "react";
import { Copy, Check, KeyRound } from "lucide-react";
import { toast } from "sonner";
import { api, type RepoRuntime } from "@/lib/api";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

type ClientTab = "gemini" | "claude-web" | "chatgpt" | "cursor" | "vscode" | "claude-code" | "antigravity";

const TABS: Array<{ id: ClientTab; label: string }> = [
  { id: "gemini", label: "Gemini Web" },
  { id: "claude-web", label: "Claude Web" },
  { id: "chatgpt", label: "ChatGPT" },
  { id: "cursor", label: "Cursor" },
  { id: "vscode", label: "VS Code" },
  { id: "claude-code", label: "Claude Code" },
  { id: "antigravity", label: "Antigravity" },
];

export function ConnectClientModal({
  open,
  repo,
  onClose,
}: {
  open: boolean;
  repo: RepoRuntime | null;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<ClientTab>("gemini");
  const [readOnly, setReadOnly] = useState(false);
  const [mintedToken, setMintedToken] = useState("");
  const [minting, setMinting] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const [pairing, setPairing] = useState<{ code: string; expiresAt: number } | null>(null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setMintedToken("");
    setCopiedKey("");
    setPairing(null);
    setReadOnly(false);
  }, [repo?.id, open]);

  useEffect(() => {
    if (!pairing) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [pairing]);

  const generatePairing = async () => {
    setPairingBusy(true);
    try {
      const res = await api<{ code: string; expiresAt: number }>("/api/admin/pin/pairing-code", { method: "POST" });
      setPairing(res);
      setNowMs(Date.now());
      try {
        await navigator.clipboard.writeText(res.code);
      } catch {
        // clipboard optional
      }
      toast.success(`Pairing code ${res.code} copied (valid 2m)`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to generate pairing code");
    } finally {
      setPairingBusy(false);
    }
  };

  if (!repo) return null;
  const baseUrl = readOnly
    ? repo.mcpRoUrl ?? `${location.origin}/mcp/${repo.id}/ro`
    : repo.mcpUrl ?? `${location.origin}/mcp/${repo.id}`;
  const isRemote = tab === "gemini" || tab === "claude-web" || tab === "chatgpt";
  const tokenDisplay = mintedToken || "<YOUR_TOKEN>";

  const copy = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      toast.success("Copied to clipboard");
      setTimeout(() => setCopiedKey(""), 1500);
    } catch {
      toast.error("Clipboard unavailable");
    }
  };

  const mint = async () => {
    setMinting(true);
    try {
      const res = await api<{ accessToken: string }>("/api/admin/tokens/create", {
        method: "POST",
        body: JSON.stringify({ repoId: repo.id, readOnly, ttlDays: 90 }),
      });
      setMintedToken(res.accessToken);
      toast.success("Bearer token created (copy now — shown once)");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to mint token");
    } finally {
      setMinting(false);
    }
  };

  let snippet = "";
  if (tab === "cursor") {
    snippet = JSON.stringify(
      { mcpServers: { [`gmcp-${repo.id}`]: { url: baseUrl, headers: { Authorization: `Bearer ${tokenDisplay}` } } } },
      null,
      2,
    );
  } else if (tab === "vscode") {
    snippet = JSON.stringify(
      { servers: { [`gmcp-${repo.id}`]: { type: "http", url: baseUrl, headers: { Authorization: `Bearer ${tokenDisplay}` } } } },
      null,
      2,
    );
  } else if (tab === "claude-code") {
    snippet = `claude mcp add --transport http gmcp-${repo.id} ${baseUrl} --header "Authorization: Bearer ${tokenDisplay}"`;
  } else if (tab === "antigravity") {
    snippet = JSON.stringify({ mcpServers: { [`gmcp-${repo.id}`]: { url: baseUrl } } }, null, 2);
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`Connect client — ${repo.name}`}
      description="Copy the exact MCP URL or configuration snippet for your client."
      className="max-w-2xl"
    >
      <div className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex gap-1 flex-wrap">
            {TABS.map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={cn(
                  "rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors",
                  tab === t.id ? "bg-primary text-primary-foreground" : "bg-secondary text-muted-foreground hover:text-foreground",
                )}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div className="flex gap-1">
            <button
              onClick={() => setReadOnly(false)}
              className={cn(
                "rounded-md px-2 py-0.5 text-xs font-medium border cursor-pointer",
                !readOnly ? "border-primary bg-primary/10 text-foreground" : "border-border text-muted-foreground",
              )}
            >
              Read/Write
            </button>
            <button
              onClick={() => setReadOnly(true)}
              className={cn(
                "rounded-md px-2 py-0.5 text-xs font-medium border cursor-pointer",
                readOnly ? "border-primary bg-primary/10 text-foreground" : "border-border text-muted-foreground",
              )}
            >
              Read-only (/ro)
            </button>
          </div>
        </div>

        <div className="rounded-lg border border-border bg-background p-3 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">MCP Connector URL</span>
            {!repo.mcpUrl && isRemote ? <Badge variant="warning">Set publicBaseUrl in Tunnel / Settings</Badge> : null}
          </div>
          <div className="flex items-center gap-2">
            <code className="flex-1 truncate text-xs font-mono">{baseUrl}</code>
            <Button variant="outline" size="sm" onClick={() => void copy(baseUrl, "url")}>
              {copiedKey === "url" ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              Copy
            </Button>
          </div>
        </div>

        {isRemote ? (
          <div className="rounded-lg border border-border bg-secondary/40 p-3 text-xs text-muted-foreground space-y-2">
            <div className="space-y-1">
              <p className="text-foreground font-medium">OAuth 2.1 flow (automatic)</p>
              <p>1. Paste the HTTPS URL above into {TABS.find((t) => t.id === tab)?.label} as a custom MCP connector.</p>
              <p>2. When prompted to authorize, enter your local approval PIN or a 2-minute pairing code.</p>
            </div>
            <div className="flex items-center gap-2 flex-wrap pt-1">
              <Button size="sm" variant="outline" disabled={pairingBusy} onClick={() => void generatePairing()}>
                <KeyRound className="h-3.5 w-3.5" />
                Generate &amp; Copy 2m Pairing Code
              </Button>
              {pairing ? (
                <div className="flex items-center gap-2">
                  <code className="font-mono font-semibold text-foreground tracking-wider">{pairing.code}</code>
                  <span className={pairing.expiresAt - nowMs <= 0 ? "text-destructive font-medium" : "text-muted-foreground"}>
                    {pairing.expiresAt - nowMs <= 0
                      ? "Expired"
                      : `${Math.floor(Math.ceil((pairing.expiresAt - nowMs) / 1000) / 60)}:${String(
                          Math.ceil((pairing.expiresAt - nowMs) / 1000) % 60,
                        ).padStart(2, "0")}`}
                  </span>
                </div>
              ) : null}
            </div>
            <p>3. Tokens are automatically scoped to <code>{repo.id}</code>{readOnly ? " (read-only)" : ""}.</p>
          </div>
        ) : (
          <div className="space-y-3">
            {tab !== "antigravity" ? (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-secondary/30 p-3">
                <div className="text-xs">
                  <div className="font-medium">Static Bearer Token (90 days)</div>
                  <div className="text-muted-foreground text-xs">
                    {mintedToken ? "Token inserted into snippet below." : "Optional: mint a token to auto-fill the snippet."}
                  </div>
                </div>
                <Button size="sm" variant="outline" disabled={minting} onClick={() => void mint()}>
                  <KeyRound className="h-3.5 w-3.5" />
                  {minting ? "Minting..." : mintedToken ? "Mint new" : "Mint token"}
                </Button>
              </div>
            ) : null}

            <div className="relative">
              <pre className="overflow-x-auto rounded-lg border border-border bg-background p-3 text-xs font-mono leading-5">
                {snippet}
              </pre>
              <Button
                variant="outline"
                size="sm"
                className="absolute top-2 right-2"
                onClick={() => void copy(snippet, "snip")}
              >
                {copiedKey === "snip" ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                Copy
              </Button>
            </div>
          </div>
        )}

        <details className="rounded-lg border border-border bg-secondary/20 px-3 py-2 text-xs">
          <summary className="cursor-pointer font-medium text-foreground select-none">
            Memory guidance (optional)
          </summary>
          <div className="mt-2 space-y-2">
            <p className="text-muted-foreground">
              Paste this short instruction into your AI client&apos;s system prompt or project rules if you want it to
              consistently recall and save repository memory:
            </p>
            <div className="relative">
              <pre className="whitespace-pre-wrap break-words rounded-md border border-border bg-background p-2.5 pr-20 text-xs font-mono leading-5 text-foreground">
                At the start of work call memory_context for your explicit repo. Use memory_search when needed. Record
                verified durable decisions and a concise episodic handoff at the end. Update outdated memories rather
                than adding contradictory duplicates; never save passwords, tokens, unrelated chat or raw large files.
                Verify recalled information against current repo.
              </pre>
              <Button
                variant="outline"
                size="sm"
                className="absolute top-2 right-2"
                onClick={() =>
                  void copy(
                    "At the start of work call memory_context for your explicit repo. Use memory_search when needed. Record verified durable decisions and a concise episodic handoff at the end. Update outdated memories rather than adding contradictory duplicates; never save passwords, tokens, unrelated chat or raw large files. Verify recalled information against current repo.",
                    "memory-guidance",
                  )
                }
              >
                {copiedKey === "memory-guidance" ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                Copy
              </Button>
            </div>
          </div>
        </details>
      </div>
    </Dialog>
  );
}
