import { CheckCircle2, Plus, Target, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { GoalItem } from "@/lib/api";
import { cn, fmtTime } from "@/lib/utils";

export interface WorkspaceGoalsProps {
  goals: GoalItem[];
  goalTitle: string;
  goalNote: string;
  onGoalTitleChange: (title: string) => void;
  onGoalNoteChange: (note: string) => void;
  onAddGoal: (e: React.FormEvent) => void;
  onToggleGoal: (g: GoalItem) => void;
  onDeleteGoal: (g: GoalItem) => void;
}

export function WorkspaceGoals({
  goals,
  goalTitle,
  goalNote,
  onGoalTitleChange,
  onGoalNoteChange,
  onAddGoal,
  onToggleGoal,
  onDeleteGoal,
}: WorkspaceGoalsProps) {
  return (
    <>
      <form onSubmit={onAddGoal} className="rounded-lg border border-border bg-card p-3 space-y-2">
        <div className="flex gap-2">
          <Input
            value={goalTitle}
            onChange={(e) => onGoalTitleChange(e.target.value)}
            placeholder="Add a workspace goal..."
            className="h-8 text-xs"
          />
          <Button type="submit" size="sm" className="h-8 shrink-0" disabled={!goalTitle.trim()}>
            <Plus className="h-3.5 w-3.5" />
            Add
          </Button>
        </div>
        <Input
          value={goalNote}
          onChange={(e) => onGoalNoteChange(e.target.value)}
          placeholder="Optional note or acceptance criteria..."
          className="h-8 text-xs"
        />
      </form>

      {goals.length === 0 ? (
        <div className="flex flex-col items-center justify-center text-center gap-2 py-10 px-6">
          <Target className="h-6 w-6 text-muted-foreground" />
          <div className="text-sm font-medium">No goals yet</div>
          <p className="text-xs text-muted-foreground max-w-xs">
            Add goals here or let MCP clients track progress via <code>add_goal</code>, <code>update_goal</code>,{" "}
            <code>complete_goal</code>, and <code>list_goals</code>.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {goals.map((g) => (
            <div
              key={g.id}
              className={cn(
                "flex items-start justify-between gap-3 rounded-lg border p-3 transition-colors",
                g.status === "completed" ? "border-border/60 bg-card/40 opacity-75" : "border-border bg-card",
              )}
            >
              <button
                type="button"
                onClick={() => onToggleGoal(g)}
                className="flex items-start gap-2.5 text-left min-w-0 flex-1 cursor-pointer"
                title={g.status === "completed" ? "Reopen goal" : "Mark completed"}
              >
                <CheckCircle2
                  className={cn(
                    "h-4 w-4 mt-0.5 shrink-0",
                    g.status === "completed" ? "text-success" : "text-muted-foreground/60",
                  )}
                />
                <div className="min-w-0 space-y-0.5">
                  <div
                    className={cn(
                      "text-xs font-medium",
                      g.status === "completed" && "line-through text-muted-foreground",
                    )}
                  >
                    {g.title}
                  </div>
                  {g.note ? <p className="text-xs text-muted-foreground whitespace-pre-wrap">{g.note}</p> : null}
                  <div className="flex items-center gap-2 pt-0.5">
                    <Badge variant="outline" className="font-mono">
                      r{g.revision}
                    </Badge>
                    <span className="text-xs font-mono tabular-nums text-muted-foreground">
                      {fmtTime(g.updatedAt)}
                    </span>
                  </div>
                </div>
              </button>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 shrink-0"
                title="Delete goal"
                onClick={() => onDeleteGoal(g)}
              >
                <Trash2 className="h-3.5 w-3.5 text-destructive" />
              </Button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
