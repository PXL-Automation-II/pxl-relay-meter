# PXL Relay meter

The lecturer-owned sidecar of the PXL Relay assignment. It holds every protected part of the
relay: the artificial work and its proofs, the daily budget (leased from the lecturer's
services), the speed limits, the address check, signing, sending, linkcheck and the setup
report. It runs on the same machine as each `api` and `deliverer` and listens on `127.0.0.1`
only. Its contract is section 11 of `docs/SPEC.md` in the relay repository.

Students use this image as it is. A delivery with a missing or wrong proof or seal fails at the
lecturer's receivers. The proofs need no secret, so anyone can compute them; the receivers
recompute about 1 in 50 of them, so a wrong proof is found by sampling, not on every delivery.
The attempt proof binds the event id and the attempt number only (not the URL or the body), so
one computation could be reused across a fan-out; binding it to more needs a new salt version
agreed with the lecturer's services.

## Run

```sh
docker run -d --name meter --network host --restart unless-stopped \
  --read-only --cap-drop=ALL --security-opt no-new-privileges \
  -e RECEIVER_KEY=... -e APP_ENV=prod -e ALLOWED_PRIVATE_TARGET=10.0.1.23:9000 \
  ghcr.io/pxl-automation-ii/pxl-relay-meter:0.4.2
```

The meter writes no files, so it runs with a read-only file system, no Linux capabilities and no
privilege escalation. The image holds Node and the meter only: no npm, npx or yarn.

`--network host` puts the meter on the machine's own `127.0.0.1:8787`, where `api` and
`deliverer` reach it. On a laptop (Docker Desktop) publish it on loopback instead:
`-e METER_HOST=0.0.0.0 -p 127.0.0.1:8787:8787 -e APP_ENV=dev`. The setup report shows `METER_HOST`:
`0.0.0.0` on a machine's own network (`--network host`) would open the meter, and the
student's budget, to every machine that can reach it.

The lecturer's services (budget lease, linkcheck, receivers) are built into the image
(`src/services.ts`): `https://d2zns4lzagw7ij.cloudfront.net` since 0.4.1. 0.4.0 had none
built in and runs only as a local development run. Outside a local development run the meter refuses to start without
`RECEIVER_KEY` (`rk_` and 32 characters), with `SERVICES_URL` or `LINKCHECK_URL` on another
address, with `ALLOWED_PRIVATE_TARGET` anything but a private IP address and port, or with any of
`NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_USE_SYSTEM_CA`,
`NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_USE_ENV_PROXY`, `HTTP_PROXY` or `HTTPS_PROXY` set: they
would load other code into the meter, trust another certificate or send its calls through a
proxy. While the services can't be reached it grants nothing.

Every budget lease and linkcheck call carries the meter's `setup` in its body (since 0.4.2):
`{"meter_version", "app_env", "on_aws", "gates", "arch", "env_flags"}`, with `env_flags` the
names (never the values) of the variables above that are set. The lecturer's services refuse a
lease from a meter that isn't `prod`, on AWS, with its speed limits on and no such variable.

A local development run is `APP_ENV=dev` off AWS. Only there does the meter go without the
speed limits, reach loopback test receivers, take other services for tests (`SERVICES_URL`,
`LINKCHECK_URL`) and keep a small allowance of its own. On AWS, `APP_ENV=dev` changes none of
that, also with the instance metadata service switched off: the meter then also looks at the
board asset tag, the hypervisor UUID and the ECS and Lambda variables.

| Setting | Meaning |
| --- | --- |
| `RECEIVER_KEY` | the student's key for the lecturer's services (`rk_` and 32 characters); required outside a local development run. Sent in `receiver-key`, never in `Authorization` or a URL |
| `APP_ENV` | `prod` (also anything but `dev`); `dev` off AWS is a local development run |
| `SERVICES_URL`, `LINKCHECK_URL` | only in a local development run, for tests: other services than the built-in ones |
| `ALLOWED_PRIVATE_TARGET` | `host:port` of the student's test receiver: the one internal address deliveries may go to. Outside a local development run a private IP address (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7), not loopback or a name |
| `DELIVERY_TIMEOUT_MS` | per attempt, a whole number from 100 to 10000, default 10000: the same value as the `deliverer`'s. Anything else stops the meter at startup |
| `METER_PORT` | a port from 1 to 65535, default 8787 (also when empty) |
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
  The meter asks the lecturer's linkcheck at most 2 times a second (a burst of 5); a call waits
  at most 4 s for its turn, then answers `unavailable` (since 0.4.2).
- `POST /v1/intake` and `POST /v1/seal` have the same 15 s limit as `/v1/send` (since 0.4.2):
  beyond it, or when at most 256 pieces of work already wait, `429` with reason `rate`, and an
  intake's budget goes back. `waited_ms` counts from the call's arrival (leases and work
  included); `work_ms` is the work alone, at intake too.
- A `429` from `/v1/intake` or `/v1/send` has reason `budget` only when the daily budget is used
  up; `services_unavailable` when the lecturer's services can't be reached or refused the lease
  for another reason (`/healthz` shows which), and `rate` for a burst faster than leases come in.
- `PUT /v1/setup`: at most 8 services, 360 bytes of settings each as the header carries them
  (non-ASCII is sent as `\uXXXX`), and the whole `webhook-relay-setup` header at most 4,096 bytes;
  a report too large is refused with `413` and the limit. The answer, like `/healthz`, carries
  `boot_id`, a random UUID made when the meter starts: a relay that sees it change reports again,
  since the reports live only in the meter's memory.
- `POST /v1/send` refuses a URL with a user name or password, a `request_number` above 10000
  and an `accepted_at` that isn't ISO 8601 time (`400`). A URL on an IP address that may not be
  reached is answered at once, without spending budget or work.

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

The parity is for one unit on one thread. The meter runs 2 at a time: a t3.small's 2 vCPUs are
hyperthreads of one core (11.6 units a second), a t4g.small's are 2 cores (14.6 units a second),
so ARM has about 26% more capacity; parity at 2 threads would take about 690,000 rounds on ARM. The 2026-12-04
run used Amazon Linux's Node 22; `calibrate/` now runs the bench in the meter's own base image and
prints the count for parity at 2 threads. Changing the ARM count changes what the lecturer's proof
checkers accept, so it waits for that run. PBKDF2 runs on libuv's thread pool, the seal (bcryptjs,
plain JavaScript) on the main thread: about 10 ms per seal.

## Changes

- **0.4.2**: `boot_id` in `/healthz` and the `PUT /v1/setup` answer; the setup header is printable
  ASCII and at most 4,096 bytes (413 beyond it), with `arch`, `env_flags` and `METER_HOST`, and
  comes last among the headers; `setup` in every lease and linkcheck body; no start outside a local
  development run with a variable that steers Node, a malformed `RECEIVER_KEY` or an
  `ALLOWED_PRIVATE_TARGET` that isn't a private IP address; intake and seal bounded like send;
  linkcheck at most 2 a second; reason `services_unavailable`; lease `Retry-After`, `refused`
  and `min_version_from` honoured; more IPv6 forms of loopback and IPv4 blocked; JSON log lines
  for state changes and a shutdown deadline; an image without npm.
