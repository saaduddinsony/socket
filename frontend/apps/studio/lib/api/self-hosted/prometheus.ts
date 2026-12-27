// The server's measurements in the text format Prometheus reads, for Grafana and other
// monitoring tools. Served at /socket/v1/metrics to the service key only.

import type { MetricSample } from './metrics'

type Counters = NonNullable<
  NonNullable<MetricSample['api']>[keyof NonNullable<MetricSample['api']>]
>
type Line = { labels?: Record<string, string>; value: number }
type Family = { name: string; help: string; type: 'gauge' | 'counter'; lines: Line[] }

/** The kernel counts processor time in hundredths of a second */
const TICKS_PER_SECOND = 100

const escapeLabel = (value: string) =>
  value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')

function render(families: Family[]) {
  const out: string[] = []
  for (const { name, help, type, lines } of families) {
    const usable = lines.filter((line) => Number.isFinite(line.value))
    if (usable.length === 0) continue
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`)
    for (const { labels, value } of usable) {
      const text = Object.entries(labels ?? {})
        .map(([key, label]) => `${key}="${escapeLabel(label)}"`)
        .join(',')
      out.push(`${name}${text ? `{${text}}` : ''} ${value}`)
    }
  }
  return out.join('\n') + '\n'
}

/** A part of the sample that could not be measured is left out, never reported as 0. */
export function toPrometheus(sample: MetricSample, version: string): string {
  const { cpu, memory, disk, diskIo, database, api } = sample
  const one = (value: number | undefined): Line[] => (value === undefined ? [] : [{ value }])
  const perService = (pick: (counters: Counters) => number) =>
    Object.entries(api ?? {}).map(([service, counters]) => ({
      labels: { service },
      value: pick(counters),
    }))

  return render([
    {
      name: 'socket_info',
      help: 'The Socket release this server runs.',
      type: 'gauge',
      lines: [{ labels: { version }, value: 1 }],
    },
    {
      name: 'socket_cpu_seconds_total',
      help: 'Processor time of the whole server since it started, by what it was spent on.',
      type: 'counter',
      lines: cpu
        ? (['user', 'system', 'iowait', 'idle'] as const).map((mode) => ({
            labels: { mode },
            value: cpu[mode] / TICKS_PER_SECOND,
          }))
        : [],
    },
    {
      name: 'socket_memory_total_bytes',
      help: 'Memory of the server.',
      type: 'gauge',
      lines: one(memory?.total),
    },
    {
      name: 'socket_memory_available_bytes',
      help: 'Memory a program could still get without swapping.',
      type: 'gauge',
      lines: one(memory?.available),
    },
    {
      name: 'socket_swap_total_bytes',
      help: 'Swap space of the server.',
      type: 'gauge',
      lines: one(memory?.swapTotal),
    },
    {
      name: 'socket_swap_free_bytes',
      help: 'Swap space not in use.',
      type: 'gauge',
      lines: one(memory?.swapFree),
    },
    {
      name: 'socket_disk_size_bytes',
      help: 'Size of the disk that holds the data.',
      type: 'gauge',
      lines: one(disk?.size),
    },
    {
      name: 'socket_disk_used_bytes',
      help: 'Space in use on the disk that holds the data.',
      type: 'gauge',
      lines: one(disk?.used),
    },
    {
      name: 'socket_disk_read_bytes_total',
      help: 'Bytes read from all disks since the server started.',
      type: 'counter',
      lines: one(diskIo?.readBytes),
    },
    {
      name: 'socket_disk_written_bytes_total',
      help: 'Bytes written to all disks since the server started.',
      type: 'counter',
      lines: one(diskIo?.writtenBytes),
    },
    {
      name: 'socket_database_size_bytes',
      help: 'Size of the default database.',
      type: 'gauge',
      lines: one(database?.sizeBytes),
    },
    {
      name: 'socket_database_wal_bytes',
      help: 'Size of the write-ahead log of the default database.',
      type: 'gauge',
      lines: one(database?.walBytes),
    },
    {
      name: 'socket_database_connections',
      help: 'Client connections to the default database.',
      type: 'gauge',
      lines: one(database?.connections),
    },
    {
      name: 'socket_database_max_connections',
      help: 'Connections the default database allows.',
      type: 'gauge',
      lines: one(database?.maxConnections),
    },
    {
      name: 'socket_api_requests_total',
      help: 'Requests through the API gateway since it started, by service.',
      type: 'counter',
      lines: perService((counters) => counters.requests),
    },
    {
      name: 'socket_api_client_errors_total',
      help: 'Requests answered with a 4xx status.',
      type: 'counter',
      lines: perService((counters) => counters.clientErrors),
    },
    {
      name: 'socket_api_server_errors_total',
      help: 'Requests answered with a 5xx status.',
      type: 'counter',
      lines: perService((counters) => counters.serverErrors),
    },
    {
      name: 'socket_api_request_duration_seconds_sum',
      help: 'Time spent answering requests. Divide its rate by the rate of the count for the average.',
      type: 'counter',
      lines: perService((counters) => counters.latencyMsSum / 1000),
    },
    {
      name: 'socket_api_request_duration_seconds_count',
      help: 'Requests that were timed.',
      type: 'counter',
      lines: perService((counters) => counters.latencyCount),
    },
    {
      name: 'socket_api_received_bytes_total',
      help: 'Bytes received by the API gateway.',
      type: 'counter',
      lines: perService((counters) => counters.bytesIn),
    },
    {
      name: 'socket_api_sent_bytes_total',
      help: 'Bytes sent by the API gateway.',
      type: 'counter',
      lines: perService((counters) => counters.bytesOut),
    },
  ])
}
