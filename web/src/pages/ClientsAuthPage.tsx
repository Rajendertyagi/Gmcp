import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import { CheckCircle2, Copy, Eye, KeyRound, RefreshCw, ShieldCheck, Trash2, XCircle, AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import {
  api,
  setAdminToken,
  type AdminState,
  type OAuthClientSummary,
  type TokenSummary,
  type TunnelHealth,
} from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Switch } from "@/components/ui/switch";
import { ConfirmDialog } from "@/components/ui/dialog";
import { fmtDateTime } from "@/lib/utils";
import { FORM_SECTION_MAX_CLASS } from "@/components/layout/layout-contract";
import { PageContainer, PageHeader } from "@/components/layout/page-layout";
function detectClientLabel(client: OAuthClientSummary): string {
  const name = client.clientName?.trim();
  const uris = client.redirectUris.join(" ").toLowerCase();
  if (/gemini\.google\.com|googleusercontent\.com/.test(uris)) return "Gemini";
  if (/claude\.ai|claude\.com/.test(uris)) return "Claude";
  if (/chatgpt\.com/.test(uris)) return "ChatGPT";
  if (name) return name;
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(client.redirectUris[0] ?? "")) return "Local";
  return "OAuth";
}

function fmtCountdown(remainingMs: number): string {
  if (remainingMs <= 0) return "Expired";
  const totalSec = Math.ceil(remainingMs / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `Expires in ${m}:${String(s).padStart(2, "0")}`;
}

function getOriginSafe(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return null;
  }
}

export function ClientsAuthPage({ state, tunnel }: { state: AdminState | null; tunnel: TunnelHealth | null }) {
  const [clients, setClients] = useState<OAuthClientSummary[]>([]);
  const [tokens, setTokens] = useState<TokenSummary[]>([]);
  const [pinPath, setPinPath] = useState("");
  const [pinValue, setPinValue] = useState("");
  const [pairing, setPairing] = useState<{ code: string; expiresAt: number } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [mintRepo, setMintRepo] = useState("");
  const [mintReadOnly, setMintReadOnly] = useState(false);
  const [mintTtl, setMintTtl] = useState(90);
  const [mintedToken, setMintedToken] = useState("");
  const [revokeAllOpen, setRevokeAllOpen] = useState(false);
  const [rotateAdminOpen, setRotateAdminOpen] = useState(false);
  const [rotatePinOpen, setRotatePinOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await api<{
        authPinPath: string;
        clients: OAuthClientSummary[];
        tokens: TokenSummary[];
      }>("/api/admin/oauth");
      setPinPath(res.authPinPath);
      setClients(res.clients);
      setTokens(res.tokens);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load OAuth state");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!pairing) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [pairing]);

  const copy = (text: string, label = "Copied") => {
    void navigator.clipboard.writeText(text).then(
      () => toast.success(label),
      () => toast.error("Clipboard unavailable"),
    );
  };

  const revealPin = async () => {
    try {
      const res = await api<{ pin: string }>("/api/admin/pin/reveal", { method: "POST" });
      setPinValue(res.pin);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to reveal PIN");
    }
  };

  const rotatePin = async () => {
    try {
      const res = await api<{ pin: string }>("/api/admin/pin/rotate", { method: "POST" });
      setPinValue(res.pin);
      toast.success("Static approval PIN rotated");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Rotate failed");
    }
  };

  const generatePairing = async (autoCopy = false) => {
    try {
      const res = await api<{ code: string; expiresAt: number }>("/api/admin/pin/pairing-code", { method: "POST" });
      setPairing(res);
      setNowMs(Date.now());
      if (autoCopy) {
        copy(res.code, `Pairing code ${res.code} copied (valid 2m)`);
      } else {
        toast.success("2-minute pairing code generated");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to create pairing code");
    }
  };

  const rotateAdmin = async () => {
    try {
      const res = await api<{ adminToken: string }>("/api/admin/admin-token/rotate", { method: "POST" });
      setAdminToken(res.adminToken);
      toast.success("Admin token rotated and updated in this session");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Rotate failed");
    }
  };

  const mintToken = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await api<{ accessToken: string }>("/api/admin/tokens/create", {
        method: "POST",
        body: JSON.stringify({ repoId: mintRepo || undefined, readOnly: mintReadOnly, ttlDays: mintTtl }),
      });
      setMintedToken(res.accessToken);
      toast.success("Bearer token created — copy it now (shown once)");
      void load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Mint failed");
    }
  };

  const removeClient = async (clientId: string) => {
    try {
      const res = await api<{ revokedTokens: number }>("/api/admin/oauth/clients/remove", {
        method: "POST",
        body: JSON.stringify({ clientId }),
      });
      toast.success(`Client removed (${res.revokedTokens} tokens revoked)`);
      void load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Remove failed");
    }
  };

  const revokeId = async (id: string) => {
    try {
      await api("/api/admin/tokens/revoke", { method: "POST", body: JSON.stringify({ action: "id", id }) });
      toast.success("Token revoked");
      void load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Revoke failed");
    }
  };

  const revokeAll = async () => {
    try {
      const res = await api<{ revoked: number }>("/api/admin/tokens/revoke", {
        method: "POST",
        body: JSON.stringify({ action: "all" }),
      });
      toast.success(`Revoked ${res.revoked} token entries`);
      void load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Revoke failed");
    }
  };

  const clientMap = useMemo(() => new Map(clients.map((c) => [c.clientId, c])), [clients]);
  const tokenCountByClient = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of tokens) {
      if (t.clientId) map.set(t.clientId, (map.get(t.clientId) ?? 0) + 1);
    }
    return map;
  }, [tokens]);

  const activePublicUrl = state?.config.publicBaseUrl?.trim() ?? "";
  const activePublicOrigin = getOriginSafe(activePublicUrl);
  const pairingRemainingMs = pairing ? pairing.expiresAt - nowMs : 0;
  const pairingExpired = pairing !== null && pairingRemainingMs <= 0;

  return (
    <PageContainer variant="fluid">
      <PageHeader
        title="Clients & Auth"
        description="Manage OAuth approvals, 2-minute pairing codes, static Bearer tokens, and connected clients."
        actions={
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>
        }
      />

      {/* Tunnel & OAuth Readiness Strip */}
      <div className="flex items-center justify-between gap-3 flex-wrap rounded-lg border border-border bg-card px-4 py-2.5 text-xs min-w-0">
        <div className="flex items-center gap-3 flex-wrap min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-muted-foreground shrink-0">Public URL:</span>
            {activePublicUrl ? (
              <code className="font-mono text-xs min-w-0 break-all">{activePublicUrl}</code>
            ) : (
              <Link href="/admin/tunnel" className="text-warning hover:underline flex items-center gap-1">
                <AlertTriangle className="h-3.5 w-3.5" /> Local-only mode
              </Link>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">OAuth Discovery:</span>
            {tunnel?.configured && tunnel.ok && tunnel.oauthDiscovery?.ok ? (
              <Badge variant="success" className="gap-1">
                <CheckCircle2 className="h-3 w-3" /> Ready
              </Badge>
            ) : (
              <Badge variant={activePublicUrl ? "destructive" : "secondary"} className="gap-1">
                <XCircle className="h-3 w-3" /> {activePublicUrl ? "Unreachable" : "Local"}
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-muted-foreground">Redirect Hosts:</span>
            {(state?.config.allowedRedirectHosts ?? []).map((h) => (
              <Badge key={h} variant="outline" className="font-mono text-xs">
                {h}
              </Badge>
            ))}
          </div>
        </div>
        <Link href="/admin/settings" className="text-xs text-primary hover:underline shrink-0">
          Edit in Settings
        </Link>
      </div>

      {/* Pairing Code + Static PIN + Admin Token */}
      <div className="grid md:grid-cols-3 gap-4">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5"><ShieldCheck className="h-4 w-4" /> 2-Min Pairing Code</CardTitle>
            <CardDescription>One-time code for approving a single OAuth connection</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex items-center justify-between rounded-md border border-border bg-background px-3 py-2">
              <div className="min-w-0">
                <code className="text-lg font-mono font-semibold tracking-widest">
                  {pairing ? pairing.code : "--- ---"}
                </code>
                {pairing ? (
                  <div className={`text-xs mt-0.5 ${pairingExpired ? "text-destructive font-medium" : "text-muted-foreground"}`}>
                    {fmtCountdown(pairingRemainingMs)}
                  </div>
                ) : null}
              </div>
              {pairing ? (
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={pairingExpired}
                  onClick={() => copy(pairing.code, "Pairing code copied")}
                >
                  <Copy className="h-3.5 w-3.5" />
                </Button>
              ) : null}
            </div>
            <Button size="sm" className="w-full" onClick={() => void generatePairing(true)}>
              Generate &amp; Copy
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Static Approval PIN</CardTitle>
            <CardDescription className="truncate font-mono text-xs">{pinPath || "SQLite secrets store (gmcp.sqlite)"}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex items-center justify-between rounded-md border border-border bg-background px-3 py-2">
              <code className="text-xs font-mono truncate">{pinValue || "(hidden)"}</code>
              {pinValue ? (
                <Button variant="ghost" size="icon" onClick={() => copy(pinValue, "PIN copied")}>
                  <Copy className="h-3.5 w-3.5" />
                </Button>
              ) : null}
            </div>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" className="flex-1" onClick={() => void revealPin()}>
                <Eye className="h-3.5 w-3.5" /> Reveal
              </Button>
              <Button variant="destructive" size="sm" onClick={() => setRotatePinOpen(true)}>
                Rotate
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Admin Session Token</CardTitle>
            <CardDescription>Protects local Admin UI API requests</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-xs text-muted-foreground">
              Protects <code>/api/admin/*</code> against cross-site browser requests. Rotating updates this tab automatically.
            </p>
            <Button variant="destructive" size="sm" className="w-full" onClick={() => setRotateAdminOpen(true)}>
              Rotate admin token
            </Button>
          </CardContent>
        </Card>
      </div>

      {/* Mint Static API Token */}
      <Card className={FORM_SECTION_MAX_CLASS}>
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5"><KeyRound className="h-4 w-4" /> Mint Static Bearer Token</CardTitle>
          <CardDescription>For local MCP clients (Cursor, VS Code, Claude Code, MCP Inspector) without OAuth</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <form onSubmit={(e) => void mintToken(e)} className="flex items-end gap-3 flex-wrap">
            <div className="space-y-1 min-w-44">
              <label className="text-xs text-muted-foreground">Repository</label>
              <Select
                value={mintRepo}
                onValueChange={setMintRepo}
                ariaLabel="Repository"
                options={[
                  { value: "", label: "Any enabled repo" },
                  ...(state?.repos ?? []).map((r) => ({ value: r.id, label: `${r.name} (${r.id})` })),
                ]}
              />
            </div>
            <div className="space-y-1 w-28">
              <label className="text-xs text-muted-foreground">TTL (days)</label>
              <Input
                type="number"
                min={1}
                max={3650}
                value={mintTtl}
                onChange={(e) => setMintTtl(Math.max(1, Math.min(3650, Number(e.target.value) || 90)))}
              />
            </div>
            <div className="pb-2">
              <Switch checked={mintReadOnly} onChange={setMintReadOnly} label="Read-only (/ro)" />
            </div>
            <Button type="submit" size="sm">Create token</Button>
          </form>
          {mintedToken ? (
            <div className="flex items-center gap-2 rounded-md border border-success/30 bg-success/10 px-3 py-2">
              <code className="text-xs font-mono truncate flex-1">{mintedToken}</code>
              <Button variant="outline" size="sm" onClick={() => copy(mintedToken, "Token copied")}>
                <Copy className="h-3.5 w-3.5" /> Copy
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* OAuth Clients */}
      <Card className="overflow-hidden">
        <CardHeader>
          <CardTitle>OAuth Clients ({clients.length})</CardTitle>
        </CardHeader>
        <Table>
          <TableHeader>
            <TableRow className="border-t border-border bg-secondary/40 hover:bg-secondary/40">
              <TableHead>Client</TableHead>
              <TableHead>Redirect URIs</TableHead>
              <TableHead>Last Authorized</TableHead>
              <TableHead>Tokens</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {clients.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="px-4 py-6 text-center text-muted-foreground">
                  No OAuth clients registered yet.
                </TableCell>
              </TableRow>
            ) : (
              clients.map((c) => (
                <TableRow key={c.clientId}>
                  <TableCell>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <Badge variant="outline">{detectClientLabel(c)}</Badge>
                      <span className="font-mono text-xs text-muted-foreground">{c.clientId}</span>
                    </div>
                  </TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">
                    {c.redirectUris.map((u) => <div key={u}>{u}</div>)}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground tabular-nums">
                    {c.authorizedAt ? fmtDateTime(c.authorizedAt) : "Not yet"}
                  </TableCell>
                  <TableCell className="tabular-nums">{tokenCountByClient.get(c.clientId) ?? 0}</TableCell>
                  <TableCell className="text-right">
                    <Button variant="ghost" size="sm" onClick={() => void removeClient(c.clientId)}>
                      <Trash2 className="h-3.5 w-3.5 text-destructive" /> Remove
                    </Button>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>

      {/* Active Tokens */}
      <Card className="overflow-hidden">
        <CardHeader className="flex-row items-center justify-between">
          <CardTitle>Active MCP Tokens ({tokens.length})</CardTitle>
          {tokens.length > 0 ? (
            <Button variant="destructive" size="sm" onClick={() => setRevokeAllOpen(true)}>
              Revoke all
            </Button>
          ) : null}
        </CardHeader>
        <Table>
          <TableHeader>
            <TableRow className="border-t border-border bg-secondary/40 hover:bg-secondary/40">
              <TableHead>Hash ID</TableHead>
              <TableHead>Client</TableHead>
              <TableHead>Kind</TableHead>
              <TableHead>Repo</TableHead>
              <TableHead>Access</TableHead>
              <TableHead>Expires</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tokens.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="px-4 py-6 text-center text-muted-foreground">
                  No active MCP tokens.
                </TableCell>
              </TableRow>
            ) : (
              tokens.map((t) => {
                const client = t.clientId ? clientMap.get(t.clientId) : undefined;
                const clientLabel = !t.clientId
                  ? "Static Bearer"
                  : client
                    ? detectClientLabel(client)
                    : t.clientId;
                const tokenOrigin = getOriginSafe(t.resource);
                const staleUrl = Boolean(activePublicOrigin && tokenOrigin && tokenOrigin !== activePublicOrigin);
                return (
                  <TableRow key={t.id}>
                    <TableCell className="font-mono text-xs">{t.id}</TableCell>
                    <TableCell>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span>{clientLabel}</span>
                        {staleUrl ? <Badge variant="warning">Stale URL</Badge> : null}
                      </div>
                    </TableCell>
                    <TableCell><Badge variant="outline">{t.kind}</Badge></TableCell>
                    <TableCell className="font-mono text-xs">{t.repoId ?? "(any)"}</TableCell>
                    <TableCell>
                      <Badge variant={t.readOnly ? "secondary" : "warning"}>{t.readOnly ? "read-only" : "read/write"}</Badge>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground tabular-nums">{fmtDateTime(t.expiresAt)}</TableCell>
                    <TableCell className="text-right">
                      <Button variant="ghost" size="sm" onClick={() => void revokeId(t.id)}>Revoke</Button>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </Card>

      <ConfirmDialog
        open={rotatePinOpen}
        title="Rotate static approval PIN?"
        description="Existing OAuth tokens keep working, but the previous static approval PIN will stop working immediately."
        confirmLabel="Rotate"
        destructive
        onClose={() => setRotatePinOpen(false)}
        onConfirm={rotatePin}
      />
      <ConfirmDialog
        open={revokeAllOpen}
        title="Revoke all MCP tokens?"
        description="Every connected MCP client will need to re-authorize or receive a new token."
        confirmLabel="Revoke all"
        destructive
        onClose={() => setRevokeAllOpen(false)}
        onConfirm={revokeAll}
      />
      <ConfirmDialog
        open={rotateAdminOpen}
        title="Rotate admin session token?"
        description="This tab updates automatically; any other open /admin tab should be refreshed."
        confirmLabel="Rotate"
        destructive
        onClose={() => setRotateAdminOpen(false)}
        onConfirm={rotateAdmin}
      />
    </PageContainer>
  );
}
