import { describe, expect, it } from "vitest";

import { clusterTotals, describePrimaryNode } from "./primaryNode";

const resources = {
  host: {
    hostname: "studio.example.com",
    platform: "Linux",
    release: "6.8.0",
    arch: "x64",
    uptimeSeconds: 1,
    uptimeFormatted: "1s",
    nodeVersion: "v22",
    serverTime: "",
    deploymentType: "",
  },
  cpu: { cores: 2, model: "", speedMhz: 0, usagePercent: 0, loadAverage: [] },
  memory: { totalBytes: 4 * 1024 ** 3 },
} as any;

describe("describePrimaryNode", () => {
  it("reports what the server measured", () => {
    expect(describePrimaryNode(resources)).toEqual({
      known: true,
      cores: 2,
      memoryGb: 4,
      cpuLabel: "2 cores · x64",
      memoryLabel: "4 GB RAM",
      osLabel: "Linux 6.8.0",
      host: "studio.example.com",
    });
  });

  it("invents nothing while the measurements are missing", () => {
    for (const missing of [
      undefined,
      null,
      { host: {}, cpu: {}, memory: {} } as any,
    ]) {
      const summary = describePrimaryNode(missing);
      expect(summary.known).toBe(false);
      expect(summary.cores).toBe(0);
      expect(summary.memoryGb).toBe(0);
      expect(summary.host).toBeNull();
    }
  });

  it("says core for a single core", () => {
    const one = { ...resources, cpu: { ...resources.cpu, cores: 1 } };
    expect(describePrimaryNode(one).cpuLabel).toBe("1 core · x64");
  });
});

describe("clusterTotals", () => {
  it("adds only what workers reported", () => {
    const primary = describePrimaryNode(resources);
    expect(
      clusterTotals(primary, [
        { cpu_cores: 4, memory_total_mb: 2048 },
        { cpu_cores: null, memory_total_mb: undefined },
      ]),
    ).toEqual({ cores: 6, memoryGb: "6" });
  });

  it("is zero before anything is measured", () => {
    expect(clusterTotals(describePrimaryNode(undefined), [])).toEqual({
      cores: 0,
      memoryGb: "0",
    });
  });
});
