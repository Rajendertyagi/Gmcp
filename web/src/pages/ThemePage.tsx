import { useEffect, useMemo, useState } from "react";
import { Palette, RotateCcw, Check } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import {
  applyCustomTheme,
  parseThemeInput,
  saveCachedCustomTheme,
  type CustomTheme,
} from "@/lib/theme-override";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/input";
import { PAGE_GRID_CLASS } from "@/components/layout/layout-contract";
import { PageContainer, PageHeader } from "@/components/layout/page-layout";
const PREVIEW_TOKENS = [
  { key: "--background", label: "Background" },
  { key: "--sidebar", label: "Sidebar" },
  { key: "--card", label: "Card" },
  { key: "--border", label: "Border" },
  { key: "--primary", label: "Primary" },
  { key: "--secondary", label: "Secondary" },
  { key: "--muted", label: "Muted" },
  { key: "--accent", label: "Accent" },
  { key: "--destructive", label: "Destructive" },
  { key: "--success", label: "Success" },
  { key: "--warning", label: "Warning" },
] as const;

interface ThemeApiResponse {
  ok: boolean;
  light: Record<string, string>;
  dark: Record<string, string>;
  updatedAt: string | null;
  ignoredCount?: number;
}

function SwatchGrid({ title, tokens }: { title: string; tokens: Record<string, string> }) {
  return (
    <div className="space-y-2">
      <div className="text-xs font-medium text-muted-foreground">{title}</div>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
        {PREVIEW_TOKENS.map(({ key, label }) => {
          const val = tokens[key];
          return (
            <div key={key} className="flex items-center gap-2 rounded-md border border-border bg-background/50 px-2 py-1.5">
              <span
                className="h-5 w-5 rounded border border-border shrink-0"
                style={val ? { background: val } : undefined}
                title={val ?? "Using default"}
              />
              <div className="min-w-0">
                <div className="text-xs font-medium truncate">{label}</div>
                <div className="text-xs font-mono text-muted-foreground truncate">
                  {val ?? "default"}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function ThemePage() {
  const [input, setInput] = useState("");
  const [saved, setSaved] = useState<CustomTheme>({ light: {}, dark: {}, updatedAt: null });
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);

  useEffect(() => {
    void api<ThemeApiResponse>("/api/admin/theme")
      .then((res) => {
        const next: CustomTheme = { light: res.light ?? {}, dark: res.dark ?? {}, updatedAt: res.updatedAt ?? null };
        setSaved(next);
        applyCustomTheme(next);
        saveCachedCustomTheme(next);
      })
      .catch(() => {
        // leave current theme untouched on transient error
      });
  }, []);

  const parsed = useMemo(() => {
    if (!input.trim()) return null;
    return parseThemeInput(input);
  }, [input]);

  const savedLightCount = Object.keys(saved.light).length;
  const savedDarkCount = Object.keys(saved.dark).length;
  const hasSaved = savedLightCount > 0 || savedDarkCount > 0;

  const handleApply = async () => {
    const check = parseThemeInput(input);
    if (!check.ok) {
      toast.error(check.error);
      return;
    }
    setSaving(true);
    try {
      const res = await api<ThemeApiResponse>("/api/admin/theme", {
        method: "POST",
        body: JSON.stringify({ light: check.data.light, dark: check.data.dark }),
      });
      const next: CustomTheme = { light: res.light, dark: res.dark, updatedAt: res.updatedAt };
      setSaved(next);
      applyCustomTheme(next);
      saveCachedCustomTheme(next);
      toast.success(
        `Theme applied (${Object.keys(res.light).length} light, ${Object.keys(res.dark).length} dark` +
          (check.data.ignoredCount > 0 ? `, ${check.data.ignoredCount} ignored` : "") +
          ")",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save theme");
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setResetting(true);
    try {
      await api<ThemeApiResponse>("/api/admin/theme", { method: "DELETE" });
      const empty: CustomTheme = { light: {}, dark: {}, updatedAt: null };
      setSaved(empty);
      applyCustomTheme(null);
      saveCachedCustomTheme(null);
      setInput("");
      toast.success("Reset to built-in default theme");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to reset theme");
    } finally {
      setResetting(false);
    }
  };

  const previewLight = parsed?.ok ? parsed.data.light : saved.light;
  const previewDark = parsed?.ok ? parsed.data.dark : saved.dark;

  return (
    <PageContainer variant="fluid">
      <PageHeader
        title={
          <span className="inline-flex items-center gap-2">
            <Palette className="h-5 w-5 text-primary" />
            Theme
          </span>
        }
        description={
          <>
            Paste tweakcn JSON or <code>:root</code> / <code>.dark</code> CSS. Saved to SQLite (<code>gmcp.sqlite</code>) and applied live with no restart.
          </>
        }
        actions={
          <>
            <Badge variant={hasSaved ? "success" : "outline"} className="text-xs">
              {hasSaved ? `Custom (${savedLightCount} light / ${savedDarkCount} dark)` : "Built-in default"}
            </Badge>
            <Button variant="outline" size="sm" onClick={() => void handleReset()} disabled={!hasSaved || resetting}>
              <RotateCcw className="h-3.5 w-3.5" />
              Reset to Default
            </Button>
          </>
        }
      />

      <div className={PAGE_GRID_CLASS.themeSplit}>
      <Card className="min-w-0">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Import from tweakcn</CardTitle>
          <CardDescription>
            Accepts JSON (<code>cssVars.light</code> / <code>cssVars.dark</code>, with or without <code>--</code>) or CSS.
            Only colors and radius used by GMcp are saved; fonts, shadows, and extra tokens are ignored. Missing colors keep defaults.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={'{\n  "cssVars": {\n    "light": { "background": "...", "primary": "..." },\n    "dark": { "background": "...", "primary": "..." }\n  }\n}'}
            rows={10}
            className="font-mono text-xs"
          />

          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="text-xs">
              {parsed ? (
                parsed.ok ? (
                  <span className="text-success">
                    Parsed {parsed.data.format.toUpperCase()}: {Object.keys(parsed.data.light).length} light,{" "}
                    {Object.keys(parsed.data.dark).length} dark
                    {parsed.data.ignoredCount > 0 ? ` (${parsed.data.ignoredCount} unsupported ignored)` : ""}
                  </span>
                ) : (
                  <span className="text-destructive">{parsed.error}</span>
                )
              ) : (
                <span className="text-muted-foreground">
                  Get a preset from{" "}
                  <a
                    href="https://tweakcn.com/editor/theme"
                    target="_blank"
                    rel="noreferrer"
                    className="text-primary hover:underline"
                  >
                    tweakcn.com/editor/theme
                  </a>
                </span>
              )}
            </div>
            <Button size="sm" onClick={() => void handleApply()} disabled={saving || !parsed?.ok}>
              <Check className="h-3.5 w-3.5" />
              {saving ? "Saving..." : "Apply & Save"}
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card className="min-w-0">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">{parsed?.ok ? "Preview (unsaved)" : "Active Theme Tokens"}</CardTitle>
          <CardDescription>
            Tokens marked <code>default</code> use the built-in colors from <code>index.css</code>.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <SwatchGrid title="Light Mode (:root)" tokens={previewLight} />
          <SwatchGrid title="Dark Mode (.dark)" tokens={previewDark} />
        </CardContent>
      </Card>
      </div>
    </PageContainer>
  );
}
