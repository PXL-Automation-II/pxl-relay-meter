// The meter's work on this machine: PBKDF2-HMAC-SHA256, 16 bytes, as in src/work.ts.
import { pbkdf2, pbkdf2Sync } from "node:crypto";
import { availableParallelism } from "node:os";

const ROUNDS = 150_000;
const once = (i) => pbkdf2Sync(`evt_${i}:nonce`, "pxl-relay/intake/v1", ROUNDS, 16, "sha256");
for (let i = 0; i < 5; i++) once(i); // warm up

const single = [];
for (let i = 0; i < 40; i++) {
  const t = performance.now();
  once(i);
  single.push(performance.now() - t);
}
single.sort((a, b) => a - b);
const median = single[20];
console.log(`pbkdf2 rounds=${ROUNDS} single_thread_median_ms=${median.toFixed(1)} p10=${single[4].toFixed(1)} p90=${single[36].toFixed(1)} cpus=${availableParallelism()}`);

// Two at a time, like the meter's pool of 2, for 30 seconds: units per second the machine sustains.
const asyncOnce = (i) => new Promise((r, j) => pbkdf2(`evt_${i}:n`, "pxl-relay/attempt/v1", ROUNDS, 16, "sha256", (e) => (e ? j(e) : r())));
const end = Date.now() + 30_000;
let done = 0;
await Promise.all([0, 1].map(async (w) => { while (Date.now() < end) { await asyncOnce(w * 1e6 + done); done++; } }));
console.log(`pbkdf2 pool=2 seconds=30 per_second=${(done / 30).toFixed(2)}`);

for (const target of [100, 125, 150]) {
  console.log(`rounds_per_unit_for_${target}ms=${Math.round((ROUNDS * target) / median / 1000) * 1000}`);
}
