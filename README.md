# PXL Relay meter

The lecturer-owned sidecar of the PXL Relay assignment. It holds every protected part of the
relay: the artificial work and its proofs, the daily budget (leased from the lecturer's
services), the speed limits, the address check, signing, sending, linkcheck and the setup
report. It runs on the same machine as each `api` and `deliverer` and listens on `127.0.0.1`
only. Its contract is section 11 of `docs/SPEC.md` in the relay repository.

Students use this image as it is: a delivery or an intake proof that didn't come from the
meter fails at the lecturer's receivers.

## Run

```sh
docker run -d --name meter --network host --restart unless-stopped \
  -e RECEIVER_KEY=... -e APP_ENV=prod -e ALLOWED_PRIVATE_TARGET=10.0.1.23:9000 \
  ghcr.io/<owner>/pxl-relay-meter:<version>
```

`--network host` puts the meter on the machine's own `127.0.0.1:8787`, where `api` and
`deliverer` reach it. On a laptop (Docker Desktop) publish it on loopback instead:
`-e METER_HOST=0.0.0.0 -p 127.0.0.1:8787:8787 -e APP_ENV=dev`.

The lecturer's services (budget lease, linkcheck, receivers) are built into the image
(`src/services.ts`): `https://d2zns4lzagw7ij.cloudfront.net` since 0.4.1. 0.4.0 had none
built in and runs only as a local development run. Outside a local development run the meter refuses to start without
`RECEIVER_KEY`, or with `SERVICES_URL` or `LINKCHECK_URL` on another address, and while the
services can't be reached it grants nothing.

A local development run is `APP_ENV=dev` off AWS. Only there does the meter go without the
speed limits, reach loopback test receivers, take other services for tests (`SERVICES_URL`,
`LINKCHECK_URL`) and keep a small allowance of its own. On AWS, `APP_ENV=dev` changes none of
that, also with the instance metadata service switched off: the meter then also looks at the
board asset tag, the hypervisor UUID and the ECS and Lambda variables.

| Setting | Meaning |
| --- | --- |
| `RECEIVER_KEY` | the student's key for the lecturer's services; required outside a local development run. Sent in `receiver-key`, never in `Authorization` or a URL |
| `APP_ENV` | `prod` (also anything but `dev`); `dev` off AWS is a local development run |
| `SERVICES_URL`, `LINKCHECK_URL` | only in a local development run, for tests: other services than the built-in ones |
| `ALLOWED_PRIVATE_TARGET` | `host:port` of the student's test receiver: the one internal address deliveries may go to |
| `DELIVERY_TIMEOUT_MS` | per attempt, a whole number from 100 to 10000, default 10000: the same value as the `deliverer`'s. Anything else stops the meter at startup |
| `METER_PORT` | default 8787 |
| `METER_HOST` | `127.0.0.1` (default) or `0.0.0.0` inside a container published on the host's loopback |

## Limits on a call

- `POST /v1/send` spends at most 15 s before the request goes out: the budget lease, the
  speed limit and the wait for the work pool. Beyond that it answers `429` with reason `rate`
  and `retry_after_s` 5, sends nothing and gives the budget back. One attempt then takes at
  most about 15 s plus `DELIVERY_TIMEOUT_MS`, inside the deliverer's SQS visibility timeout
  (`DELIVERY_TIMEOUT_MS` + 30 s), so a message can't come back while its attempt is still on
  its way. A caller that hangs up before the request goes out also gets nothing sent.
- `POST /v1/send` takes the event's `nonce` (optional, as at `/v1/intake`): since 0.4.0 the
  size of the work comes from the nonce, or from the event id without one, and is the same for
  the intake and every attempt. A non-empty nonce goes out with the delivery as
  `webhook-relay-nonce`.
- `POST /v1/send` takes a seal only as bcrypt at cost 7 (`$2a$07$` from pgcrypto's
  `gen_salt('bf', 7)`, or `$2b$07$`), as the lecturer's services check it; any other cost is
  refused with `400` (since 0.3.3).
- `POST /v1/linkcheck` takes `timeout_ms` as a whole number from 100 to 30000, default 5000
  when left out. Any other value is refused with `400` (before 0.3.2 it quietly became 5000).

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
