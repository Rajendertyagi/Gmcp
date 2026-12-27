import type { HealthResponse } from "../types.ts";

export interface HealthContext {
  version: string;
  instanceId: string;
}

export function createHealthResponse(ctx: HealthContext): HealthResponse {
  return {
    ok: true,
    name: "gmcp",
    version: ctx.version,
    instanceId: ctx.instanceId,
  };
}

export function handleHealth(ctx: HealthContext): Response {
  return Response.json(createHealthResponse(ctx));
}
