// The meter's work on this machine: PBKDF2-HMAC-SHA256, 16 bytes, as in src/work.ts.
// user-data.sh.tftpl runs it in the meter's own base image (Node 26), not the distribution's Node.
import { pbkdf2, pbkdf2Sync } from "node:crypto";
import { availableParallelism } from "node:os";

const ROUNDS = 150_000;
/** Units a second a t3.small sustains at 150,000 rounds with 2 threads (results-2026-12-04.txt): the x86 reference. */
const X86_POOL2_PER_SECOND = 11.6;
const once = (i) => pbkdf2Sync(`evt_${i}:nonce`, "pxl-relay/intake/v2", ROUNDS, 16, "sha256");
for (let i = 0; i < 5; i++) once(i); // warm up

const single = [];
for (let i = 0; i < 40; i++) {
  const t = performance.now();
  once(i);
  single.push(performance.now() - t);
}
single.sort((a, b) => a - b);
const median = single[20];
console.log(`node ${process.version} openssl ${process.versions.openssl} arch ${process.arch}`);
console.log(`pbkdf2 rounds=${ROUNDS} single_thread_median_ms=${median.toFixed(1)} p10=${single[4].toFixed(1)} p90=${single[36].toFixed(1)} cpus=${availableParallelism()}`);

// Two at a time, like the meter's pool of 2, for 30 seconds: units per second the machine sustains.
const asyncOnce = (i) => new Promise((r, j) => pbkdf2(`evt_${i}:n`, "pxl-relay/attempt/v2", ROUNDS, 16, "sha256", (e) => (e ? j(e) : r())));
const end = Date.now() + 30_000;
let done = 0;
await Promise.all([0, 1].map(async (w) => { while (Date.now() < end) { await asyncOnce(w * 1e6 + done); done++; } }));
const perSecond = done / 30;
console.log(`pbkdf2 pool=2 seconds=30 per_second=${perSecond.toFixed(2)}`);

// Parity by the time of one unit on one thread (how 2026-12-04 calibrated) ...
for (const target of [100, 125, 150]) {
  console.log(`rounds_per_unit_for_${target}ms=${Math.round((ROUNDS * target) / median / 1000) * 1000}`);
}
// ... and by throughput at the meter's pool of 2 (review M-11): the rounds per unit at which this
// machine does as many units a second as a t3.small at 150,000.
console.log(`rounds_per_unit_for_pool2_parity_with_t3_small=${Math.round((ROUNDS * perSecond) / X86_POOL2_PER_SECOND / 1000) * 1000}`);
