import { readConfig } from "./config.ts";
import { createMeter, shutdown } from "./meter.ts";
import { METER_VERSION } from "./version.ts";

// The meter: listens on 127.0.0.1 only, for the student's api and deliverer on the same machine
// (METER_HOST=0.0.0.0 only inside a container published on the host's 127.0.0.1).

/** How long a stop waits for calls still running (docker stop sends SIGKILL after 10 s). */
const SHUTDOWN_DEADLINE_MS = 8000;

/** One JSON line per state change on stdout: startup, lease refusals, speed limits, failures. */
function log(msg: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ time: new Date().toISOString(), msg, ...fields }));
}

// Logged, not fatal: one failing promise mustn't take every caller's meter down (M-12).
process.on("unhandledRejection", (err) => log("unhandled rejection", { error: (err as Error)?.stack ?? String(err) }));

let config;
let meter;
try {
  config = readConfig();
  meter = await createMeter({ config, log });
} catch (err) {
  log("meter refuses to start", { version: METER_VERSION, error: (err as Error).message });
  process.exit(1);
}
const { server } = meter;
server.on("error", (err: Error & { code?: string }) => {
  // EADDRINUSE and the like: say so in one line instead of a stack trace (M-21).
  log("meter can't listen", { version: METER_VERSION, host: config.host, port: config.port, code: err.code, error: err.message });
  process.exit(1);
});
server.listen(config.port, config.host, () => {
  log("meter listening", {
    version: METER_VERSION, boot_id: meter.setup.bootId, host: config.host, port: config.port, gates: meter.gates.view(),
    app_env: config.appEnv, env_flags: config.envFlags,
  });
});
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.once(sig, () => {
    log("meter stopping", { signal: sig });
    void shutdown(server, SHUTDOWN_DEADLINE_MS).then(() => process.exit(0));
  });
}
