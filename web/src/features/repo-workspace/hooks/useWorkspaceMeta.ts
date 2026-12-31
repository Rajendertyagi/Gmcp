import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { api, type GoalItem, type RepoRuntime, type RepoToolsResponse, type SteerNote } from "@/lib/api";
import { createRepoRequestGuard } from "@/lib/repo-request-guard";
import { createSteerLoadGuard, summarizeSteerNotes } from "@/lib/steer-state";

export interface UseWorkspaceMetaOptions {
  repoId: string;
  repo: RepoRuntime | null;
}

export function useWorkspaceMeta({ repoId, repo }: UseWorkspaceMetaOptions) {
  const guardRef = useRef(createRepoRequestGuard(repoId));
  const steerLoadGuardRef = useRef(createSteerLoadGuard(repoId));

  const [toolsView, setToolsView] = useState<"calls" | "catalog">("calls");
  const [catalog, setCatalog] = useState<RepoToolsResponse | null>(null);
  const [expandedCatalog, setExpandedCatalog] = useState<Record<string, boolean>>({});

  const [goals, setGoals] = useState<GoalItem[]>([]);
  const [goalTitle, setGoalTitle] = useState("");
  const [goalNote, setGoalNote] = useState("");

  const [steerNotes, setSteerNotes] = useState<SteerNote[]>([]);
  const [steerText, setSteerText] = useState("");
  const steerSummary = useMemo(() => summarizeSteerNotes(steerNotes), [steerNotes]);

  useLayoutEffect(() => {
    const guard = guardRef.current;
    const steerGuard = steerLoadGuardRef.current;
    guard.activateRepo(repoId);
    steerGuard.setActiveRepo(repoId);
    setCatalog(null);
    setExpandedCatalog({});
    setGoals([]);
    setGoalTitle("");
    setGoalNote("");
    setSteerNotes([]);
    setSteerText("");
    return () => {
      guard.invalidate();
      steerGuard.invalidate();
    };
  }, [repoId]);

  const loadToolsCatalog = useCallback(async () => {
    if (!guardRef.current.canStartRequest(repoId)) return;
    const token = guardRef.current.beginChannel("toolsCatalog", repoId);
    try {
      const res = await api<RepoToolsResponse>(`/api/admin/repos/${encodeURIComponent(token.repoId)}/tools`);
      if (!guardRef.current.isChannelCurrent(token)) return;
      setCatalog(res);
    } catch {
      if (!guardRef.current.isChannelCurrent(token)) return;
      setCatalog(null);
    }
  }, [repoId]);

  const loadGoals = useCallback(async () => {
    if (!guardRef.current.canStartRequest(repoId)) return;
    const token = guardRef.current.beginChannel("goals", repoId);
    try {
      const res = await api<{ goals: GoalItem[] }>(`/api/admin/repos/${encodeURIComponent(token.repoId)}/goals`);
      if (!guardRef.current.isChannelCurrent(token)) return;
      setGoals(res.goals);
    } catch {
      if (!guardRef.current.isChannelCurrent(token)) return;
      setGoals([]);
    }
  }, [repoId]);

  const loadSteerNotes = useCallback(async () => {
    if (!guardRef.current.canStartRequest(repoId)) return;
    const gen = guardRef.current.currentGenerationToken();
    const token = steerLoadGuardRef.current.beginLoad(repoId);
    try {
      const res = await api<{ notes: SteerNote[] }>(`/api/admin/repos/${encodeURIComponent(token.repoId)}/steer`);
      if (!guardRef.current.isGenerationCurrent(gen) || !steerLoadGuardRef.current.isCurrent(token)) return;
      setSteerNotes(res.notes);
    } catch {
      if (!guardRef.current.isGenerationCurrent(gen) || !steerLoadGuardRef.current.isCurrent(token)) return;
      setSteerNotes([]);
    }
  }, [repoId]);

  useEffect(() => {
    void loadToolsCatalog();
  }, [loadToolsCatalog, repo?.allowWrite, repo?.allowShell, repo?.pausedWrites]);

  useEffect(() => {
    void loadGoals();
    void loadSteerNotes();
  }, [repoId, loadGoals, loadSteerNotes]);

  const toggleCatalogItem = useCallback((name: string) => {
    setExpandedCatalog((prev) => ({ ...prev, [name]: !prev[name] }));
  }, []);

  const addGoal = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const title = goalTitle.trim();
      if (!title || !guardRef.current.canStartRequest(repoId)) return;
      const gen = guardRef.current.currentGenerationToken();
      const note = goalNote.trim() || undefined;
      try {
        await api(`/api/admin/repos/${encodeURIComponent(gen.repoId)}/goals`, {
          method: "POST",
          body: JSON.stringify({ action: "add", title, note }),
        });
        if (!guardRef.current.isGenerationCurrent(gen)) return;
        setGoalTitle("");
        setGoalNote("");
        void loadGoals();
      } catch (err) {
        if (!guardRef.current.isGenerationCurrent(gen)) return;
        toast.error(err instanceof Error ? err.message : "Failed to add goal");
      }
    },
    [repoId, goalTitle, goalNote, loadGoals],
  );

  const toggleGoal = useCallback(
    async (g: GoalItem) => {
      if (!guardRef.current.canStartRequest(repoId)) return;
      const gen = guardRef.current.currentGenerationToken();
      try {
        await api(`/api/admin/repos/${encodeURIComponent(gen.repoId)}/goals`, {
          method: "POST",
          body: JSON.stringify({
            action: "update",
            id: g.id,
            status: g.status === "completed" ? "open" : "completed",
          }),
        });
        if (!guardRef.current.isGenerationCurrent(gen)) return;
        void loadGoals();
      } catch (err) {
        if (!guardRef.current.isGenerationCurrent(gen)) return;
        toast.error(err instanceof Error ? err.message : "Failed to update goal");
      }
    },
    [repoId, loadGoals],
  );

  const deleteGoal = useCallback(
    async (g: GoalItem) => {
      if (!guardRef.current.canStartRequest(repoId)) return;
      const gen = guardRef.current.currentGenerationToken();
      try {
        await api(`/api/admin/repos/${encodeURIComponent(gen.repoId)}/goals`, {
          method: "POST",
          body: JSON.stringify({ action: "delete", id: g.id }),
        });
        if (!guardRef.current.isGenerationCurrent(gen)) return;
        void loadGoals();
      } catch (err) {
        if (!guardRef.current.isGenerationCurrent(gen)) return;
        toast.error(err instanceof Error ? err.message : "Failed to delete goal");
      }
    },
    [repoId, loadGoals],
  );

  const addSteerNote = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const text = steerText.trim();
      if (!text || !guardRef.current.canStartRequest(repoId)) return;
      const gen = guardRef.current.currentGenerationToken();
      try {
        await api(`/api/admin/repos/${encodeURIComponent(gen.repoId)}/steer`, {
          method: "POST",
          body: JSON.stringify({ action: "add", text }),
        });
        if (guardRef.current.isGenerationCurrent(gen) && steerLoadGuardRef.current.isActiveRepo(gen.repoId)) {
          setSteerText("");
          void loadSteerNotes();
        }
      } catch (err) {
        if (!guardRef.current.isGenerationCurrent(gen)) return;
        toast.error(err instanceof Error ? err.message : "Failed to queue note");
      }
    },
    [repoId, steerText, loadSteerNotes],
  );

  const deleteSteerNote = useCallback(
    async (id: string) => {
      if (!guardRef.current.canStartRequest(repoId)) return;
      const gen = guardRef.current.currentGenerationToken();
      try {
        await api(`/api/admin/repos/${encodeURIComponent(gen.repoId)}/steer`, {
          method: "POST",
          body: JSON.stringify({ action: "delete", id }),
        });
        if (guardRef.current.isGenerationCurrent(gen) && steerLoadGuardRef.current.isActiveRepo(gen.repoId)) {
          void loadSteerNotes();
        }
      } catch (err) {
        if (!guardRef.current.isGenerationCurrent(gen)) return;
        toast.error(err instanceof Error ? err.message : "Failed to delete note");
      }
    },
    [repoId, loadSteerNotes],
  );

  const clearAckedSteer = useCallback(async () => {
    if (!guardRef.current.canStartRequest(repoId)) return;
    const gen = guardRef.current.currentGenerationToken();
    try {
      await api(`/api/admin/repos/${encodeURIComponent(gen.repoId)}/steer`, {
        method: "POST",
        body: JSON.stringify({ action: "clear", scope: "acked" }),
      });
      if (guardRef.current.isGenerationCurrent(gen) && steerLoadGuardRef.current.isActiveRepo(gen.repoId)) {
        void loadSteerNotes();
      }
    } catch (err) {
      if (!guardRef.current.isGenerationCurrent(gen)) return;
      toast.error(err instanceof Error ? err.message : "Failed to clear acknowledged notes");
    }
  }, [repoId, loadSteerNotes]);

  return {
    toolsView,
    setToolsView,
    catalog,
    expandedCatalog,
    toggleCatalogItem,
    loadToolsCatalog,
    goals,
    goalTitle,
    setGoalTitle,
    goalNote,
    setGoalNote,
    loadGoals,
    addGoal,
    toggleGoal,
    deleteGoal,
    steerNotes,
    steerText,
    setSteerText,
    steerSummary,
    loadSteerNotes,
    addSteerNote,
    deleteSteerNote,
    clearAckedSteer,
  };
}
