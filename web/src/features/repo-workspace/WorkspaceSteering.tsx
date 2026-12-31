import { Plus, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { SteerNote } from "@/lib/api";
import type { SteerSummary } from "@/lib/steer-state";
import { cn, fmtTime } from "@/lib/utils";

export interface WorkspaceSteeringProps {
  steerNotes: SteerNote[];
  steerSummary: SteerSummary;
  steerText: string;
  onSteerTextChange: (text: string) => void;
  onAddSteerNote: (e: React.FormEvent) => void;
  onDeleteSteerNote: (id: string) => void;
  onClearAckedSteer: () => void;
}

export function WorkspaceSteering({
  steerNotes,
  steerSummary,
  steerText,
  onSteerTextChange,
  onAddSteerNote,
  onDeleteSteerNote,
  onClearAckedSteer,
}: WorkspaceSteeringProps) {
  return (
    <div className="rounded-lg border border-border bg-card p-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs font-semibold">Mid-run Notes</span>
          {steerSummary.unackedCount > 0 ? (
            <Badge variant="warning" className="text-xs">
              {steerSummary.unackedCount} unacknowledged
            </Badge>
          ) : null}
        </div>
        {steerSummary.ackedCount > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs text-muted-foreground"
            onClick={onClearAckedSteer}
          >
            Clear acknowledged
          </Button>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">
        Queue a note for the agent mid-run. Pending notes are shown on the next successful tool response (receipt
        unconfirmed) and remain unacknowledged until explicitly acknowledged via <code>check_notes</code>{" "}
        (acknowledgement does not independently verify task completion).
      </p>
      <form onSubmit={onAddSteerNote} className="flex gap-2">
        <Input
          value={steerText}
          onChange={(e) => onSteerTextChange(e.target.value)}
          placeholder="Steer the running agent (e.g. skip tests for now, check routes.ts)..."
          className="h-8 text-xs"
        />
        <Button type="submit" size="sm" className="h-8 shrink-0" disabled={!steerText.trim()}>
          <Plus className="h-3.5 w-3.5" />
          Queue
        </Button>
      </form>
      {steerNotes.length > 0 ? (
        <div className="space-y-1.5 pt-1">
          {steerNotes.map((n) => (
            <div
              key={n.id}
              className={cn(
                "flex items-start justify-between gap-2 rounded-md border px-2.5 py-2 text-xs",
                n.status === "pending"
                  ? "border-warning/40 bg-warning/5"
                  : n.status === "shown"
                    ? "border-primary/40 bg-primary/5"
                    : "border-border/60 bg-background/40 opacity-75",
              )}
            >
              <div className="min-w-0 space-y-1">
                <div className="whitespace-pre-wrap break-words">{n.text}</div>
                <div className="flex items-center gap-2 flex-wrap text-xs text-muted-foreground font-mono">
                  <Badge
                    variant={
                      n.status === "pending" ? "warning" : n.status === "shown" ? "secondary" : "outline"
                    }
                    className="text-xs px-1.5 py-0"
                  >
                    {n.status === "pending"
                      ? "Pending"
                      : n.status === "shown"
                        ? "Shown (unconfirmed)"
                        : "Acknowledged"}
                  </Badge>
                  <span>{fmtTime(n.createdAt)}</span>
                  {n.shownCount > 0 ? <span>shown {n.shownCount}x</span> : null}
                  {n.lastShownVia ? <span>via {n.lastShownVia}</span> : null}
                  {n.ackedAt ? <span>acked {fmtTime(n.ackedAt)}</span> : null}
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-6 w-6 shrink-0 text-muted-foreground hover:text-destructive"
                onClick={() => onDeleteSteerNote(n.id)}
                title="Delete note"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
