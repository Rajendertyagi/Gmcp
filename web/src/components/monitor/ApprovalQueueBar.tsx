import { useEffect, useState } from "react";
import { Link } from "wouter";
import { Check, Clock, GitBranch, ShieldAlert, X } from "lucide-react";
import { toast } from "sonner";
import {
  approveGitApproval,
  rejectGitApproval,
  type GitApprovalRecord,
} from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

function formatRemaining(expiresAt: string, nowMs: number): string {
  const diffSec = Math.max(0, Math.ceil((Date.parse(expiresAt) - nowMs) / 1000));
  if (diffSec <= 0) return "expiring";
  if (diffSec < 60) return `${diffSec}s left`;
  const mins = Math.floor(diffSec / 60);
  const rem = diffSec % 60;
  return `${mins}m ${rem}s left`;
}

export function ApprovalQueueBar({
  approvals,
  onResolved,
}: {
  approvals: GitApprovalRecord[];
  onResolved?: () => void;
}) {
  const [busyIds, setBusyIds] = useState<Record<string, "approve" | "reject">>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (approvals.length === 0) return;
    const id = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [approvals.length]);

  if (approvals.length === 0) return null;

  const handleApprove = async (item: GitApprovalRecord) => {
    setBusyIds((prev) => ({ ...prev, [item.id]: "approve" }));
    try {
      const res = await approveGitApproval(item.id);
      if (res.ok) {
        toast.success(`Approved ${item.operation} on ${item.repoName}`);
        onResolved?.();
      } else {
        toast.error(res.error || "Failed to approve Git operation");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to approve Git operation");
    } finally {
      setBusyIds((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
    }
  };

  const handleReject = async (item: GitApprovalRecord) => {
    setBusyIds((prev) => ({ ...prev, [item.id]: "reject" }));
    try {
      const res = await rejectGitApproval(item.id);
      if (res.ok) {
        toast.info(`Rejected ${item.operation} on ${item.repoName}`);
        onResolved?.();
      } else {
        toast.error(res.error || "Failed to reject Git operation");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to reject Git operation");
    } finally {
      setBusyIds((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
    }
  };

  return (
    <div className="rounded-lg border border-warning/40 bg-warning/10 p-4 space-y-3">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2 text-warning">
          <ShieldAlert className="h-4 w-4 shrink-0" />
          <span className="text-sm font-semibold">
            {approvals.length} Git {approvals.length === 1 ? "action" : "actions"} awaiting approval
          </span>
        </div>
        <span className="text-xs text-muted-foreground">
          Agent MCP Git calls paused by your repository policy
        </span>
      </div>

      <div className="space-y-2">
        {approvals.map((item) => {
          const busy = busyIds[item.id];
          return (
            <div
              key={item.id}
              className="flex items-center justify-between gap-3 flex-wrap rounded-md border border-border bg-card px-3 py-2.5"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <Link
                    href={`/admin/repos/${encodeURIComponent(item.repoId)}`}
                    className="text-xs font-semibold hover:underline"
                  >
                    {item.repoName}
                  </Link>
                  <Badge variant="outline" className="font-mono">
                    {item.operation}
                  </Badge>
                  {item.targetBranch ? (
                    <Badge variant="warning" className="font-mono">
                      <GitBranch className="h-3 w-3 mr-1" />
                      {item.targetBranch}
                    </Badge>
                  ) : null}
                  <span className="inline-flex items-center gap-1 text-xs text-muted-foreground tabular-nums">
                    <Clock className="h-3 w-3" />
                    {formatRemaining(item.expiresAt, nowMs)}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground truncate">{item.summary}</p>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={Boolean(busy)}
                  onClick={() => void handleReject(item)}
                >
                  <X className="h-3.5 w-3.5" />
                  {busy === "reject" ? "Rejecting..." : "Reject"}
                </Button>
                <Button
                  size="sm"
                  disabled={Boolean(busy)}
                  onClick={() => void handleApprove(item)}
                >
                  <Check className="h-3.5 w-3.5" />
                  {busy === "approve" ? "Running..." : "Approve"}
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
