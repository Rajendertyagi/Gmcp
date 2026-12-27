import { Badge } from "@/components/ui/badge";

type SchemaProp = {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  default?: unknown;
  items?: { type?: string };
};

export function extractSchemaParams(inputSchema: Record<string, unknown>): Array<{
  name: string;
  type: string;
  required: boolean;
  description: string;
  enumValues: string[];
  defaultValue?: string;
}> {
  const props =
    inputSchema.properties && typeof inputSchema.properties === "object"
      ? (inputSchema.properties as Record<string, SchemaProp>)
      : {};
  const required = new Set(
    Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((x): x is string => typeof x === "string")
      : [],
  );

  return Object.entries(props).map(([name, spec]) => {
    const rawType = Array.isArray(spec.type) ? spec.type.join(" | ") : spec.type ?? "any";
    const type = rawType === "array" && spec.items?.type ? `${spec.items.type}[]` : rawType;
    return {
      name,
      type,
      required: required.has(name),
      description: typeof spec.description === "string" ? spec.description : "",
      enumValues: Array.isArray(spec.enum) ? spec.enum.map((v) => String(v)) : [],
      ...(spec.default !== undefined ? { defaultValue: JSON.stringify(spec.default) } : {}),
    };
  });
}

export function ToolParamsList({ inputSchema }: { inputSchema: Record<string, unknown> }) {
  const params = extractSchemaParams(inputSchema);
  if (params.length === 0) {
    return <div className="text-[11px] text-muted-foreground italic">No parameters required.</div>;
  }

  return (
    <div className="space-y-1.5">
      {params.map((p) => (
        <div
          key={p.name}
          className="rounded-md border border-border/70 bg-background/60 px-2.5 py-1.5 text-[11px] space-y-0.5"
        >
          <div className="flex items-center gap-1.5 flex-wrap">
            <code className="font-mono font-medium text-foreground">{p.name}</code>
            <span className="font-mono text-[10px] text-muted-foreground">{p.type}</span>
            {p.required ? (
              <Badge variant="outline" className="text-[9px] px-1 py-0 border-warning/40 text-warning">
                required
              </Badge>
            ) : (
              <span className="text-[10px] text-muted-foreground">optional</span>
            )}
            {p.defaultValue !== undefined ? (
              <span className="text-[10px] font-mono text-muted-foreground">default={p.defaultValue}</span>
            ) : null}
          </div>
          {p.enumValues.length > 0 ? (
            <div className="flex items-center gap-1 flex-wrap pt-0.5">
              {p.enumValues.map((v) => (
                <code key={v} className="rounded bg-secondary px-1 py-0.5 text-[10px] font-mono text-foreground">
                  {v}
                </code>
              ))}
            </div>
          ) : null}
          {p.description ? <p className="text-muted-foreground leading-relaxed">{p.description}</p> : null}
        </div>
      ))}
    </div>
  );
}
