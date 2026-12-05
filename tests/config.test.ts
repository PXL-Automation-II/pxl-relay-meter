import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config.ts";
import { awsSigns } from "../src/setup.ts";

const LECTURER = "https://services.example";
const prod = { APP_ENV: "prod", RECEIVER_KEY: "rk_1" };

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
