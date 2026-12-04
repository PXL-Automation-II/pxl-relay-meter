import { readConfig } from "./config.ts";
import { createMeter } from "./meter.ts";
import { METER_VERSION } from "./version.ts";

// The meter: listens on 127.0.0.1 only, for the student's api and deliverer on the same machine
// (METER_HOST=0.0.0.0 only inside a container published on the host's 127.0.0.1).
const config = readConfig();
const meter = await createMeter({ config });
meter.server.listen(config.port, config.host, () => {
  console.log(JSON.stringify({ msg: "meter listening", version: METER_VERSION, port: config.port, gates: meter.gates.view() }));
});
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => meter.server.close(() => process.exit(0)));
}
