import { resolveDataDir } from "./config.ts";
import { runSupervised } from "./ops/supervisor.ts";
import { startGmcpServer } from "./server.ts";
import { runSqliteSmoke } from "./store/sqlite-smoke.ts";

export { HTTP_IDLE_TIMEOUT_SEC, startGmcpServer } from "./server.ts";

async function main(): Promise<void> {
  const approveMigration =
    process.argv.includes("--migrate-legacy") || process.env.GMCP_APPROVE_MIGRATION === "1";

  await startGmcpServer({
    approveMigration,
    registerSignalHandlers: true,
  });
}

if (process.argv.includes("--sqlite-smoke")) {
  const report = await runSqliteSmoke(process.env.GMCP_SMOKE_DIR?.trim() || undefined);
  console.log(JSON.stringify(report));
  process.exit(0);
}

if (process.env.GMCP_SUPERVISED === "1" || process.env.GMCP_NO_SUPERVISOR === "1") {
  await main();
} else {
  const dataDir = resolveDataDir(process.env);
  const exitCode = await runSupervised({ dataDir });
  process.exit(exitCode);
}
