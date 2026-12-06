import { describe, expect, it } from "vitest";
import { readConfig, sameHost, targetProblem } from "../src/config.ts";
import { LECTURER_SERVICES_URL, originOf } from "../src/services.ts";
import { awsSigns, ENV_FLAG_NAMES, envFlags } from "../src/setup.ts";

const LECTURER = "https://services.example";
const KEY = `rk_${"a1_-".repeat(8)}`;
const prod = { APP_ENV: "prod", RECEIVER_KEY: KEY };

describe("DELIVERY_TIMEOUT_MS", () => {
  it("is 10000 when unset, as SPEC section 10 gives it", () => {
    expect(readConfig(prod, LECTURER).deliveryTimeoutMs).toBe(10_000);
    expect(readConfig({ ...prod, DELIVERY_TIMEOUT_MS: " " }, LECTURER).deliveryTimeoutMs).toBe(10_000);
  });

  it("takes a whole number from 100 to 10000, the deliverer's range", () => {
    expect(readConfig({ ...prod, DELIVERY_TIMEOUT_MS: "100" }, LECTURER).deliveryTimeoutMs).toBe(100);
    expect(readConfig({ ...prod, DELIVERY_TIMEOUT_MS: "2500" }, LECTURER).deliveryTimeoutMs).toBe(2500);
    expect(readConfig({ ...prod, DELIVERY_TIMEOUT_MS: "10000" }, LECTURER).deliveryTimeoutMs).toBe(10_000);
  });

  it("refuses anything else at startup", () => {
    for (const v of ["99", "10001", "60000", "0", "-1", "1e4", "2500.5", "ten", "0x2710"]) {
      expect(() => readConfig({ ...prod, DELIVERY_TIMEOUT_MS: v }, LECTURER), v).toThrow(/DELIVERY_TIMEOUT_MS must be a whole number from 100 to 10000/);
    }
  });
});

describe("the lecturer's services (decision 72)", () => {
  it("are built in: prod uses them without SERVICES_URL", () => {
    expect(readConfig(prod, `${LECTURER}/`)).toMatchObject({ lecturerServices: LECTURER, servicesUrl: undefined });
    // Naming the same services is allowed, for a student who still sets it.
    expect(readConfig({ ...prod, SERVICES_URL: `${LECTURER}/` }, LECTURER).servicesUrl).toBe(LECTURER);
  });

  it("can't be replaced outside APP_ENV=dev: SERVICES_URL and LINKCHECK_URL elsewhere stop the meter", () => {
    expect(() => readConfig({ ...prod, SERVICES_URL: "http://127.0.0.1:9999" }, LECTURER)).toThrow(/SERVICES_URL is fixed to the lecturer's services/);
    expect(() => readConfig({ ...prod, SERVICES_URL: "https://services.example.evil.test" }, LECTURER)).toThrow(/SERVICES_URL is fixed/);
    expect(() => readConfig({ ...prod, LINKCHECK_URL: "https://always-ok.test/check" }, LECTURER)).toThrow(/LINKCHECK_URL is fixed/);
    expect(readConfig({ ...prod, LINKCHECK_URL: `${LECTURER}/linkcheck` }, LECTURER).linkcheckUrl).toBe(`${LECTURER}/linkcheck`);
    // Any APP_ENV but dev counts as prod.
    expect(() => readConfig({ ...prod, APP_ENV: "staging", SERVICES_URL: "http://x.test" }, LECTURER)).toThrow(/SERVICES_URL is fixed/);
  });

  it("refuses prod without RECEIVER_KEY, or in a build without the services built in", () => {
    expect(() => readConfig({ APP_ENV: "prod" }, LECTURER)).toThrow(/needs RECEIVER_KEY/);
    expect(() => readConfig({}, LECTURER)).toThrow(/needs RECEIVER_KEY/); // prod is the default
    expect(() => readConfig(prod, "PENDING: the CloudFront domain of decision 74")).toThrow(/no lecturer's services built in/);
  });

  it("leaves APP_ENV=dev free at this point: whether it is local is checked at startup", () => {
    expect(readConfig({ APP_ENV: "dev", SERVICES_URL: "http://127.0.0.1:9999/" }, "PENDING"))
      .toMatchObject({ appEnv: "dev", servicesUrl: "http://127.0.0.1:9999", lecturerServices: undefined, receiverKey: undefined });
  });
});

describe("signs of AWS without the metadata service", () => {
  const none = () => { throw new Error("ENOENT"); };
  it("finds a Nitro instance by its board asset tag and a Xen one by its hypervisor UUID", () => {
    const files = (m: Record<string, string>) => (p: string) => {
      if (p in m) return m[p]!;
      throw new Error("ENOENT");
    };
    expect(awsSigns({}, files({ "/sys/devices/virtual/dmi/id/board_asset_tag": "i-0af01c0123456789a\n" }))).toEqual(["board_asset_tag"]);
    expect(awsSigns({}, files({ "/sys/hypervisor/uuid": "ec2e1916-9099-7caf-fd21-012345abcdef" }))).toEqual(["hypervisor_uuid"]);
    expect(awsSigns({}, files({ "/sys/devices/virtual/dmi/id/board_asset_tag": "Default string" }))).toEqual([]);
  });

  it("finds ECS and Lambda by their variables, and nothing on a laptop", () => {
    expect(awsSigns({ ECS_CONTAINER_METADATA_URI_V4: "http://169.254.170.2/v4/x" }, none)).toEqual(["ECS_CONTAINER_METADATA_URI_V4"]);
    expect(awsSigns({ AWS_EXECUTION_ENV: "AWS_ECS_FARGATE" }, none)).toEqual(["AWS_EXECUTION_ENV"]);
    expect(awsSigns({}, none)).toEqual([]);
  });
});

describe("the built-in lecturer's services", () => {
  it("are an https origin, nothing more (no path, no credentials)", () => {
    expect(originOf(LECTURER_SERVICES_URL)).toBe(LECTURER_SERVICES_URL);
    expect(new URL(LECTURER_SERVICES_URL).protocol).toBe("https:");
  });
});

describe("METER_PORT and RECEIVER_KEY (M-19)", () => {
  it("takes an empty METER_PORT as the default, never port 0 (a random port)", () => {
    expect(readConfig({ ...prod, METER_PORT: "" }, LECTURER).port).toBe(8787);
    expect(readConfig({ ...prod, METER_PORT: " 9000 " }, LECTURER).port).toBe(9000);
    for (const v of ["0", "65536", "-1", "80.5", "http"]) {
      expect(() => readConfig({ ...prod, METER_PORT: v }, LECTURER), v).toThrow(/METER_PORT must be a whole number from 1 to 65535/);
    }
  });

  it("refuses a RECEIVER_KEY that isn't rk_ and 32 characters outside a local development run", () => {
    for (const k of ["k", "rk_short", `rk_${"a".repeat(33)}`, `RK_${"a".repeat(32)}`, `rk_${"a".repeat(31)}!`]) {
      expect(() => readConfig({ ...prod, RECEIVER_KEY: k }, LECTURER), k).toThrow(/RECEIVER_KEY must be rk_ followed by 32/);
    }
    expect(readConfig({ APP_ENV: "dev", RECEIVER_KEY: "k" }, LECTURER).receiverKey).toBe("k");
  });
});

describe("variables that steer Node from outside (M-01, contract 0.4.2)", () => {
  it("lists which are set, names only, also in lower case", () => {
    expect(envFlags({})).toEqual([]);
    expect(envFlags({ NODE_OPTIONS: "--import=./x.mjs", https_proxy: "http://p:3128", HTTP_PROXY: " ", PATH: "/bin" }))
      .toEqual(["NODE_OPTIONS", "HTTPS_PROXY"]);
    expect(ENV_FLAG_NAMES.slice(0, 6)).toEqual(["NODE_OPTIONS", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "NODE_USE_ENV_PROXY", "HTTP_PROXY", "HTTPS_PROXY"]);
  });

  it("stops the meter outside APP_ENV=dev when any is set, and only reports them in dev", () => {
    for (const name of ENV_FLAG_NAMES) {
      expect(() => readConfig({ ...prod, [name]: "1" }, LECTURER), name).toThrow(new RegExp(`refuses to start with ${name} set`));
    }
    expect(readConfig({ APP_ENV: "dev", NODE_OPTIONS: "--inspect", NODE_EXTRA_CA_CERTS: "/ca.pem" }, LECTURER).envFlags)
      .toEqual(["NODE_OPTIONS", "NODE_EXTRA_CA_CERTS"]);
  });
});

describe("ALLOWED_PRIVATE_TARGET outside a local development run (M-10)", () => {
  it("must be a private IP address, not loopback, not a name", () => {
    for (const ok of ["10.0.1.23:9000", "172.16.4.5:80", "192.168.1.2:8080", "100.64.0.9:9000", "[fd12::5]:9000"]) {
      expect(targetProblem(ok), ok).toBeUndefined();
      expect(readConfig({ ...prod, ALLOWED_PRIVATE_TARGET: ok }, LECTURER).allowedPrivateTarget).toBe(ok);
    }
    for (const bad of ["127.0.0.1:9000", "[::1]:9000", "d2zns4lzagw7ij.cloudfront.net:443", "receiver.internal:9000", "8.8.8.8:53", "169.254.169.254:80"]) {
      expect(() => readConfig({ ...prod, ALLOWED_PRIVATE_TARGET: bad }, LECTURER), bad).toThrow(/must be a private IP address and port/);
    }
    // A local development run may name loopback or a host.
    expect(readConfig({ APP_ENV: "dev", ALLOWED_PRIVATE_TARGET: "localhost:9000" }, LECTURER).allowedPrivateTarget).toBe("localhost:9000");
  });
});

describe("the same host (M-17)", () => {
  it("ignores a trailing dot and case, and compares the port", () => {
    const s = new URL("https://d2zns4lzagw7ij.cloudfront.net");
    expect(sameHost(new URL("https://D2ZNS4LZAGW7IJ.cloudfront.net./r/x"), s)).toBe(true);
    expect(sameHost(new URL("https://d2zns4lzagw7ij.cloudfront.net:443/r/x"), s)).toBe(true);
    expect(sameHost(new URL("https://d2zns4lzagw7ij.cloudfront.net:8443/r/x"), s)).toBe(false);
    expect(sameHost(new URL("http://d2zns4lzagw7ij.cloudfront.net/r/x"), s)).toBe(false);
  });
});
