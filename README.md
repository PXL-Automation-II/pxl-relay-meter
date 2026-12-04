# PXL Relay meter

The lecturer-owned sidecar of the PXL Relay assignment. It holds every protected part of the
relay: the artificial work and its proofs, the daily budget (leased from the lecturer's
services), the speed limits, the address check, signing, sending, linkcheck and the setup
report. It runs on the same machine as each `api` and `deliverer` and listens on `127.0.0.1`
only. The contract is `docs/meter-contract.md` in the relay repository.

Students use this image as it is: a delivery or an intake proof that didn't come from the
meter fails at the lecturer's receivers.

## Run

```sh
docker run -d --name meter --network host --restart unless-stopped \
  -e RECEIVER_KEY=... -e SERVICES_URL=... -e LINKCHECK_URL=... \
  -e APP_ENV=prod -e ALLOWED_PRIVATE_TARGET=10.0.1.23:9000 \
  ghcr.io/<owner>/pxl-relay-meter:<version>
```

`--network host` puts the meter on the machine's own `127.0.0.1:8787`, where `api` and
`deliverer` reach it. On a laptop (Docker Desktop) publish it on loopback instead:
`-e METER_HOST=0.0.0.0 -p 127.0.0.1:8787:8787 -e APP_ENV=dev`. A local development run
(`APP_ENV=dev`, off EC2) has no speed limits and may also reach loopback test receivers.

| Setting | Meaning |
| --- | --- |
| `RECEIVER_KEY` | the student's key for the lecturer's services |
| `SERVICES_URL` | the lecturer's services (budget lease, receivers) |
| `LINKCHECK_URL` | the lecturer's linkcheck |
| `APP_ENV` | `prod`; `dev` off EC2 switches the speed limits off |
| `ALLOWED_PRIVATE_TARGET` | `host:port` of the student's test receiver: the one internal address deliveries may go to |
| `DELIVERY_TIMEOUT_MS` | 100 to 60000, default 10000 |
| `METER_PORT` | default 8787 |
| `METER_HOST` | `127.0.0.1` (default) or `0.0.0.0` inside a container published on the host's loopback |

## Develop

```sh
npm ci
npm test
npm run typecheck
npm start
```

The work numbers in `src/work.ts` were calibrated on 2026-12-04 (`calibrate/`): 150,000 PBKDF2
rounds per unit on x86 (122 ms on a t3.small) and 548,000 on ARM (about the same time on a
t4g.small, where 150,000 take only 33.5 ms), and bcrypt cost 7 for the seal (9.4 ms on a
db.t4g.micro). The meter picks the rounds from the processor it runs on, so the image must be
built for both linux/amd64 and linux/arm64.
