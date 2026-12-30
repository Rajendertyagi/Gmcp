export { SqliteGoalsStore as GoalsStore } from "./sqlite/goals.ts";

export type GoalStatus = "open" | "completed";

export interface GoalItem {
  id: string;
  repoId: string;
  title: string;
  note: string;
  status: GoalStatus;
  revision: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}
