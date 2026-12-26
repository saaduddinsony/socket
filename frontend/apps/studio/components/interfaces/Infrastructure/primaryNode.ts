import type { ServerResourcesData } from "./ServerResourcesDashboard";

export interface PrimaryNodeSummary {
  /** False until this server's own measurements have arrived. */
  known: boolean;
  cores: number;
  memoryGb: number;
  cpuLabel: string;
  memoryLabel: string;
  osLabel: string;
  host: string | null;
}

/**
 * What the Compute page says about the server Socket itself runs on. Everything
 * comes from that server's own measurements; nothing is assumed about it.
 */
export function describePrimaryNode(
  resources:
    | Pick<ServerResourcesData, "host" | "cpu" | "memory">
    | undefined
    | null,
): PrimaryNodeSummary {
  const cores = Number(resources?.cpu?.cores) || 0;
  const totalBytes = Number(resources?.memory?.totalBytes) || 0;
  if (!resources || cores <= 0 || totalBytes <= 0) {
    return {
      known: false,
      cores: 0,
      memoryGb: 0,
      cpuLabel: "Measuring…",
      memoryLabel: "Measuring…",
      osLabel: "",
      host: null,
    };
  }

  const memoryGb = totalBytes / 1024 ** 3;
  const arch = resources.host?.arch?.trim();
  const platform = resources.host?.platform?.trim();
  const release = resources.host?.release?.trim();

  return {
    known: true,
    cores,
    memoryGb,
    cpuLabel: [`${cores} ${cores === 1 ? "core" : "cores"}`, arch]
      .filter(Boolean)
      .join(" · "),
    memoryLabel: `${formatGb(memoryGb)} GB RAM`,
    osLabel: [platform, release].filter(Boolean).join(" "),
    host: resources.host?.hostname?.trim() || null,
  };
}

export interface ClusterNodeLike {
  cpu_cores?: number | null;
  memory_total_mb?: number | null;
}

/** Totals over this server and the remote workers that have reported in. */
export function clusterTotals(
  primary: PrimaryNodeSummary,
  nodes: ClusterNodeLike[],
) {
  const cores = nodes.reduce(
    (sum, n) => sum + (Number(n.cpu_cores) || 0),
    primary.cores,
  );
  const memoryGb = nodes.reduce(
    (sum, n) => sum + (Number(n.memory_total_mb) || 0) / 1024,
    primary.memoryGb,
  );
  return { cores, memoryGb: formatGb(memoryGb) };
}

function formatGb(value: number) {
  return value >= 10
    ? String(Math.round(value))
    : String(Math.round(value * 10) / 10);
}
