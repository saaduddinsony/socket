// Moves a project's database to a newer major version of Postgres.
//
// Only a person starts this, from the dashboard. It never runs from an update or a redeploy.
//
// The old database is never changed. A new one is built beside it in volumes of its own,
// filled with a copy, and compared with the old one. Only when the two match does the new
// one take the old one's place. The old one stays on the server, stopped, until the person
// removes it, and until then one request puts it back. Whatever goes wrong before the
// switch leaves the project on the old version as it was.

import { demux, docker, dockerRaw, execIn, inspectContainer } from './docker.mjs'
import {
  compareInventories,
  COMPARE_SETTINGS,
  CONFIG_PATH,
  createDatabaseSql,
  DATA_PATH,
  databaseCopy,
  DATABASE_SETTINGS_SQL,
  describeDifference,
  INVENTORY_SQL,
  majorOfImage,
  majorOfVersionNum,
  NEWEST_POSTGRES,
  postgresImage,
  restoreList,
  rowsSql,
  upgradeChecks,
  upgradeNames,
  volumeAt,
  WORK_PATH,
} from './postgres.mjs'

const ADMIN = 'supabase_admin'
const LABEL_VERSION = 'socket.postgres'
const LABEL_FROM = 'socket.postgres.from'
const LABEL_SWITCHED = 'socket.postgres.switched'
/** Tables up to this size are compared value by value, bigger ones by their number of rows. */
const CHECKSUM_MAX_BYTES =
  Math.max(0, Number(process.env.SOCKET_POSTGRES_UPGRADE_CHECKSUM_MB || 2048)) * 1024 * 1024

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export class UpgradeError extends Error {
  constructor(status, message, details) {
    super(message)
    this.status = status
    this.details = details
  }
}

/** @type {Map<string, object>} the running or last upgrade of each database container */
const jobs = new Map()

export const upgradeJob = (live) => jobs.get(live) ?? null
export const upgradeRunning = (live) => jobs.get(live)?.state === 'running'

// ---------------------------------------------------------------------------
// Docker
// ---------------------------------------------------------------------------

export async function imageConfig(image) {
  const { status, data } = await docker('GET', `/images/${encodeURIComponent(image)}/json`, undefined, {
    allow: [404],
  })
  return status === 404 ? null : data.Config || {}
}

export async function pullImage(image) {
  if (await imageConfig(image)) return
  const at = image.lastIndexOf(':')
  const hasTag = at > image.lastIndexOf('/')
  const query = hasTag
    ? `fromImage=${encodeURIComponent(image.slice(0, at))}&tag=${encodeURIComponent(image.slice(at + 1))}`
    : `fromImage=${encodeURIComponent(image)}&tag=latest`
  const { status, body } = await dockerRaw('POST', `/images/create?${query}`)
  const text = body.toString('utf8')
  if (status >= 400 || !(await imageConfig(image))) {
    const reason = /"message":"([^"]+)"/.exec(text)?.[1] || /"error":"([^"]+)"/.exec(text)?.[1]
    throw new Error(`The image ${image} could not be downloaded${reason ? `: ${reason}` : ''}`)
  }
}

async function volumeExists(name) {
  const { status } = await docker('GET', `/volumes/${name}`, undefined, { allow: [404] })
  return status === 200
}

async function removeVolume(name) {
  await docker('DELETE', `/volumes/${name}`, undefined, { allow: [404] })
}

async function removeContainer(name) {
  await docker('DELETE', `/containers/${name}?force=true&v=false`, undefined, { allow: [404] })
}

async function stopContainer(name, seconds = 120) {
  await docker('POST', `/containers/${name}/stop?t=${seconds}`, undefined, { allow: [304, 404] })
}

async function waitHealthy(name, seconds) {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    const info = await inspectContainer(name)
    if (!info) throw new Error(`${name} disappeared while starting`)
    const health = info.State.Health?.Status
    if (info.State.Running && (health === 'healthy' || health === undefined)) return
    if (info.State.Status === 'exited' || info.State.Status === 'dead') {
      throw new Error(`${name} stopped while starting (exit code ${info.State.ExitCode})`)
    }
    if (Date.now() > deadline) throw new Error(`${name} was not ready after ${seconds} seconds`)
    await sleep(2000)
  }
}

/** Runs one short command in a container of its own and returns what it wrote. */
async function runOnce({ name, image, script, binds = [], user = '0' }) {
  await removeContainer(name)
  await docker('POST', `/containers/create?name=${name}`, {
    Image: image,
    User: user,
    Entrypoint: ['sh', '-c'],
    Cmd: [script],
    Labels: { 'socket.postgres.tool': 'yes' },
    HostConfig: { Binds: binds, NetworkMode: 'none', RestartPolicy: { Name: 'no' } },
  })
  try {
    await docker('POST', `/containers/${name}/start`)
    const { data } = await docker('POST', `/containers/${name}/wait`)
    const { body } = await dockerRaw('GET', `/containers/${name}/logs?stdout=true&stderr=true`)
    return { exitCode: data?.StatusCode ?? 1, output: demux(body) }
  } finally {
    await removeContainer(name)
  }
}

/** Creates a container from `databaseCopy()` and joins it to all its networks. */
async function createCopy(name, { body, moreNetworks }) {
  await docker('POST', `/containers/create?name=${name}`, body)
  for (const network of moreNetworks) {
    await docker('POST', `/networks/${encodeURIComponent(network.name)}/connect`, {
      Container: name,
      EndpointConfig: network.config,
    })
  }
}

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------

/** psql in a container, as the administrator, with changes allowed even while the database holds them back. */
async function sql(container, database, statements, { host, allowFailure = false, tabs = false } = {}) {
  const cmd = ['psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', ADMIN, '-d', database]
  if (tabs) cmd.push('-F', '\t')
  if (host) cmd.push('-h', host)
  for (const statement of [].concat(statements)) cmd.push('-c', statement)
  const result = await execIn(container, cmd, ['PGOPTIONS=-c default_transaction_read_only=off'])
  if (result.exitCode !== 0 && !allowFailure) {
    throw new Error(result.output.trim().split('\n').slice(-3).join(' ').slice(0, 600) || 'A database command failed')
  }
  return result
}

async function shell(container, script, env = []) {
  const result = await execIn(container, ['sh', '-c', script], env)
  if (result.exitCode !== 0) {
    throw new Error(result.output.trim().split('\n').slice(-4).join(' ').slice(0, 800) || 'A step failed')
  }
  return result.output
}

/** Writes a text file inside a container, through its shell. */
async function writeFile(container, path, text) {
  const encoded = Buffer.from(text).toString('base64')
  await shell(container, `: > ${path}.b64`)
  for (let at = 0; at < encoded.length; at += 60000) {
    await shell(container, `printf %s "$PART" >> ${path}.b64`, [`PART=${encoded.slice(at, at + 60000)}`])
  }
  await shell(container, `base64 -d ${path}.b64 > ${path} && rm ${path}.b64`)
}

const FACTS_SQL = `
select json_build_object(
  'versionNum', current_setting('server_version_num'),
  'version', current_setting('server_version'),
  'archiving', current_setting('archive_mode') <> 'off',
  'sizeBytes', (select coalesce(sum(pg_database_size(oid)), 0) from pg_database where not datistemplate),
  'databases', (select json_agg(json_build_object(
      'name', d.datname, 'owner', r.rolname, 'encoding', pg_encoding_to_char(d.encoding),
      'provider', d.datlocprovider, 'collate', d.datcollate, 'ctype', d.datctype,
      'icuLocale', coalesce(to_jsonb(d) ->> 'daticulocale', to_jsonb(d) ->> 'datlocale'),
      'readOnly', exists (select from pg_db_role_setting s, unnest(s.setconfig) c
                          where s.setdatabase = d.oid and s.setrole = 0 and c = 'default_transaction_read_only=on'))
      order by d.datname)
    from pg_database d join pg_roles r on r.oid = d.datdba where not d.datistemplate and d.datallowconn),
  'tablespaces', (select coalesce(json_agg(spcname), '[]') from pg_tablespace where spcname not in ('pg_default', 'pg_global')),
  'preparedTransactions', (select count(*) from pg_prepared_xacts),
  'logicalSlots', (select coalesce(json_agg(slot_name), '[]') from pg_replication_slots where slot_type = 'logical'),
  'subscriptions', (select coalesce(json_agg(subname), '[]') from pg_subscription)
)`

/** What the check before an upgrade needs to know about a running database. */
async function readFacts(live) {
  const { output } = await sql(live, 'postgres', FACTS_SQL)
  const facts = JSON.parse(output.trim())
  for (const database of facts.databases || []) {
    const extensions = await sql(live, database.name, 'select extname from pg_extension order by 1')
    database.extensions = extensions.output.split('\n').filter(Boolean)
  }
  const disk = await execIn(live, ['sh', '-c', `df -Pk ${DATA_PATH} | tail -n 1 | awk '{print $4}'`])
  const freeKb = Number(disk.output.trim())
  return {
    ...facts,
    major: majorOfVersionNum(facts.versionNum),
    sizeBytes: Number(facts.sizeBytes),
    preparedTransactions: Number(facts.preparedTransactions),
    freeBytes: disk.exitCode === 0 && Number.isFinite(freeKb) ? freeKb * 1024 : null,
  }
}

/** The extensions an image brings, read from its files. Null when the image is not on the server yet. */
async function availableExtensions(image, live) {
  if (!(await imageConfig(image))) return null
  const { exitCode, output } = await runOnce({
    name: `${live}-check-${Math.random().toString(36).slice(2, 8)}`,
    image,
    script: 'ls "$(pg_config --sharedir)/extension" | sed -n "s/\\.control$//p"',
  })
  if (exitCode !== 0) return null
  const names = output.split('\n').map((line) => line.trim()).filter(Boolean)
  return names.length ? names : null
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

async function stateOf(live) {
  const info = await inspectContainer(live)
  if (!info) return null
  const labels = info.Config?.Labels || {}
  const from = Number(labels[LABEL_FROM]) || null
  const major = Number(labels[LABEL_VERSION]) || majorOfImage(info.Config?.Image)
  const parked = from ? await inspectContainer(upgradeNames(live, from, major).parked) : null
  return {
    info,
    major,
    image: info.Config?.Image,
    running: !!info.State?.Running,
    upgradedFrom: from,
    switchedAt: labels[LABEL_SWITCHED] || null,
    // The old database is still on the server and can be put back
    oldKept: !!parked,
  }
}

/** What the dashboard shows about a database's version, and whether it can be upgraded. */
export async function postgresStatus(live, { check = false, env = process.env } = {}) {
  const state = await stateOf(live)
  if (!state) throw new UpgradeError(404, `There is no database container named ${live}`)
  const target = NEWEST_POSTGRES
  const result = {
    major: state.major,
    image: state.image,
    newest: target,
    running: state.running,
    upgradedFrom: state.upgradedFrom,
    switchedAt: state.switchedAt,
    oldKept: state.oldKept,
    job: upgradeJob(live),
  }
  if (!check || !state.running || upgradeRunning(live)) return result
  const facts = await readFacts(live)
  result.major = facts.major ?? result.major
  result.version = facts.version
  result.sizeBytes = facts.sizeBytes
  result.freeBytes = facts.freeBytes
  if (result.major < target) {
    const available = await availableExtensions(postgresImage(target, env), live)
    result.checks = upgradeChecks({ ...facts, major: result.major, target, available })
    result.checkedAgainstImage = available !== null
  }
  return result
}

// ---------------------------------------------------------------------------
// Holding changes back
// ---------------------------------------------------------------------------

async function setFrozen(container, databases, frozen) {
  for (const name of databases) {
    const quoted = `"${name.replace(/"/g, '""')}"`
    await sql(
      container,
      'template1',
      frozen
        ? `alter database ${quoted} set default_transaction_read_only = on`
        : `alter database ${quoted} reset default_transaction_read_only`
    )
  }
  // Sessions keep the setting they started with, so they have to connect again
  await sql(
    container,
    'template1',
    "select count(pg_terminate_backend(pid)) from pg_stat_activity where pid <> pg_backend_pid() and backend_type = 'client backend'"
  )
}

async function frozenDatabases(container) {
  const { output, exitCode } = await sql(
    container,
    'template1',
    "select d.datname from pg_db_role_setting s join pg_database d on d.oid = s.setdatabase, unnest(s.setconfig) c where s.setrole = 0 and c = 'default_transaction_read_only=on'",
    { allowFailure: true }
  )
  return exitCode === 0 ? output.split('\n').filter(Boolean) : []
}

// ---------------------------------------------------------------------------
// The copy
// ---------------------------------------------------------------------------

async function copyDatabase({ next, live, database, step }) {
  const name = database.name
  const file = `${WORK_PATH}/${Buffer.from(name).toString('hex')}`
  const quoted = `"${name.replace(/"/g, '""')}"`

  step(`Making an empty database "${name}" with the same text order`)
  const exists = await sql(next, 'template1', `select 1 from pg_database where datname = ${literal(name)}`)
  if (exists.output.trim()) {
    // Background workers of extensions connect again by themselves, so close the door first
    await sql(next, 'template1', [
      `alter database ${quoted} with allow_connections false`,
      `select count(pg_terminate_backend(pid)) from pg_stat_activity where datname = ${literal(name)}`,
      `drop database ${quoted} with (force)`,
    ])
  }
  await sql(next, 'template1', createDatabaseSql(database))

  // One view of the old database for the copy and for the comparison, so that changes
  // made while a trial runs cannot make the two look different
  step(`Copying "${name}" out of the old database`)
  await docker('POST', `/containers/${next}/exec`, {
    AttachStdout: false,
    AttachStderr: false,
    Cmd: [
      'psql', '-X', '-q', '-At', '-h', live, '-U', ADMIN, '-d', name, '-o', `${file}.snapshot`,
      '-c', 'begin transaction isolation level repeatable read read only',
      '-c', 'select pg_export_snapshot()',
      '-c', "select pg_sleep(604800) /* socket-upgrade-snapshot */",
    ],
  }).then(({ data }) => dockerRaw('POST', `/exec/${data.Id}/start`, { Detach: true, Tty: false }))
  let snapshot = ''
  for (let attempt = 0; attempt < 60 && !snapshot; attempt++) {
    await sleep(500)
    snapshot = (await execIn(next, ['sh', '-c', `cat ${file}.snapshot 2>/dev/null`])).output.trim()
  }
  if (!/^[0-9A-F-]+$/i.test(snapshot)) throw new Error('The old database did not give a fixed view to copy from')

  try {
    await shell(
      next,
      `pg_dump -h "$OLD" -U ${ADMIN} -d "$DB" --snapshot="$SNAPSHOT" -Fc -f ${file}.dump`,
      [`OLD=${live}`, `DB=${name}`, `SNAPSHOT=${snapshot}`]
    )
    await writeFile(next, `${file}.old.sql`, `${COMPARE_SETTINGS};\n${INVENTORY_SQL};\n${rowsSql(CHECKSUM_MAX_BYTES)};\n`)
    await shell(
      next,
      `psql -X -q -At -F "$(printf '\\t')" -v ON_ERROR_STOP=1 -h "$OLD" -U ${ADMIN} -d "$DB" -c 'begin transaction isolation level repeatable read read only' -c "set transaction snapshot '$SNAPSHOT'" -f ${file}.old.sql > ${file}.old.txt`,
      [`OLD=${live}`, `DB=${name}`, `SNAPSHOT=${snapshot}`]
    )
  } finally {
    await sql(
      live,
      'template1',
      "select count(pg_terminate_backend(pid)) from pg_stat_activity where query like '%socket-upgrade-snapshot%' and pid <> pg_backend_pid()",
      { allowFailure: true }
    )
  }

  step(`Filling "${name}" in the new database`)
  const list = await shell(next, `pg_restore --list ${file}.dump`)
  await writeFile(next, `${file}.list`, restoreList(list))
  await shell(
    next,
    `pg_restore --use-list=${file}.list --single-transaction --exit-on-error -U ${ADMIN} -d "$DB" ${file}.dump`,
    [`DB=${name}`]
  )
  if (/ EXTENSION - pg_graphql /.test(list)) {
    // Makes graphql_public.graphql() and its rights again, now that everything it reads is there
    await sql(next, name, 'drop extension pg_graphql; create extension pg_graphql with schema graphql')
  }
  // Rights on schemas that an extension or a start script gave are not part of a dump
  const grants = await sql(
    live,
    name,
    `select format('grant %s on schema %I to %s%s', a.privilege_type, n.nspname,
                   case a.grantee when 0 then 'public' else a.grantee::regrole::text end,
                   case when a.is_grantable then ' with grant option' else '' end)
     from pg_namespace n, aclexplode(n.nspacl) a
     where a.grantee <> n.nspowner and n.nspname !~ '^pg_' and n.nspname <> 'information_schema'`
  )
  const schemaGrants = grants.output.split('\n').filter(Boolean)
  if (schemaGrants.length) await sql(next, name, schemaGrants.join('; '))
  await sql(
    next,
    name,
    `do $$ declare f regprocedure; begin
       if exists (select from pg_roles where rolname = 'postgres') then
         for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                  where p.proname = 'pg_stat_statements_reset' and n.nspname = 'extensions' loop
           execute format('grant all on function %s to postgres with grant option', f);
         end loop;
       end if;
     end $$`
  )

  step(`Comparing "${name}" in both databases`)
  await shell(next, `vacuumdb --analyze-only -U ${ADMIN} -d "$DB"`, [`DB=${name}`])
  await shell(
    next,
    `psql -X -q -At -F "$(printf '\\t')" -v ON_ERROR_STOP=1 -U ${ADMIN} -d "$DB" -f ${file}.old.sql > ${file}.new.txt`,
    [`DB=${name}`]
  )
  const before = await shell(next, `cat ${file}.old.txt`)
  const after = await shell(next, `cat ${file}.new.txt`)
  const differences = compareInventories(before, after)
  const rows = before.split('\n').filter((line) => line.startsWith('rows\t'))
  return {
    database: name,
    things: before.split('\n').filter(Boolean).length,
    tables: rows.length,
    countedOnly: rows.filter((line) => line.endsWith('counted only')).length,
    differences,
  }
}

const literal = (text) => `'${String(text).replace(/'/g, "''")}'`

async function copyEverything({ next, live, facts, step }) {
  step('Copying roles and passwords')
  await shell(
    next,
    `pg_dumpall -h "$OLD" -U ${ADMIN} --globals-only --no-tablespaces -f ${WORK_PATH}/roles.sql`,
    [`OLD=${live}`]
  )
  // Roles that the new version made itself answer "already exists"; their passwords and
  // settings are still taken from the old database by the lines that follow
  const roles = await execIn(next, [
    'psql', '-X', '-q', '-U', ADMIN, '-d', 'template1', '-f', `${WORK_PATH}/roles.sql`,
  ])
  const roleErrors = roles.output
    .split('\n')
    .filter((line) => /ERROR:/.test(line) && !/already exists/.test(line))
  if (roleErrors.length) throw new Error(`Roles could not be copied: ${roleErrors[0].slice(0, 300)}`)

  const reports = []
  for (const database of facts.databases) {
    reports.push(await copyDatabase({ next, live, database, step }))
  }

  step('Copying the settings of the databases')
  const settings = await sql(live, 'template1', DATABASE_SETTINGS_SQL)
  const lines = settings.output.split('\n').filter(Boolean)
  if (lines.length) await sql(next, 'template1', lines.join('\n'))
  return reports
}

// ---------------------------------------------------------------------------
// The upgrade
// ---------------------------------------------------------------------------

async function cleanUp(names, { volumes = true } = {}) {
  await removeContainer(names.next)
  await removeContainer(`${names.live}-keys`)
  if (!volumes) return
  for (const volume of [names.data, names.config, names.work]) await removeVolume(volume)
}

/**
 * @param {object} input
 * @param {string} input.live                 the database container, such as socket-<ref>-db
 * @param {'trial' | 'upgrade'} input.mode    a trial builds and compares the copy, then throws it away
 * @param {() => Promise<string[]>} input.dependents  running containers to restart after the switch
 */
export async function startUpgrade({ live, mode, dependents, env = process.env }) {
  if (mode !== 'trial' && mode !== 'upgrade') throw new UpgradeError(400, 'mode must be trial or upgrade')
  if (upgradeRunning(live)) throw new UpgradeError(409, 'An upgrade of this database is already running')
  const state = await stateOf(live)
  if (!state) throw new UpgradeError(404, `There is no database container named ${live}`)
  if (!state.running) throw new UpgradeError(409, 'The project is paused. Resume it before upgrading.')
  if (state.oldKept) {
    throw new UpgradeError(
      409,
      `The database from before the last upgrade (Postgres ${state.upgradedFrom}) is still kept. Remove it before upgrading again.`
    )
  }
  const target = NEWEST_POSTGRES
  const image = postgresImage(target, env)
  const facts = await readFacts(live)
  const from = facts.major
  const early = upgradeChecks({ ...facts, target, available: await availableExtensions(image, live) })
  if (early.blockers.length) {
    throw new UpgradeError(409, early.blockers.map((item) => item.message).join(' '), early)
  }

  const job = {
    state: 'running',
    mode,
    from,
    to: target,
    step: 'Starting',
    done: [],
    startedAt: new Date().toISOString(),
  }
  jobs.set(live, job)
  void run({ live, mode, dependents, job, image, from, target, facts }).catch(() => {})
  return job
}

async function run({ live, mode, dependents, job, image, from, target, facts: firstFacts }) {
  const names = upgradeNames(live, from, target)
  const step = (text) => {
    if (job.step && job.step !== 'Starting') job.done.push(job.step)
    job.step = text
  }
  let frozen = []
  let switched = false
  let committed = false
  try {
    step(`Downloading Postgres ${target}`)
    await pullImage(image)
    const available = await availableExtensions(image, live)
    const checks = upgradeChecks({ ...firstFacts, target, available })
    if (checks.blockers.length) throw new Error(checks.blockers.map((item) => item.message).join(' '))

    step('Preparing a new database beside the old one')
    const old = await inspectContainer(live)
    const oldImage = (await imageConfig(old.Image)) || (await imageConfig(old.Config.Image)) || {}
    const oldConfigVolume = volumeAt(old, CONFIG_PATH)
    if (!volumeAt(old, DATA_PATH)) throw new Error('The database does not keep its data in a volume')
    await cleanUp(names)
    const project = old.Config?.Labels?.['socket.project']
    for (const volume of [names.data, names.config, names.work]) {
      await docker('POST', '/volumes/create', {
        Name: volume,
        Labels: { ...(project ? { 'socket.project': project } : {}), 'socket.postgres.volume': String(target) },
      })
    }
    // The key that opens the Vault's secrets lives beside the database, not in it
    if (oldConfigVolume) {
      const keys = await runOnce({
        name: `${live}-keys`,
        image,
        binds: [`${oldConfigVolume}:/old:ro`, `${names.config}:${CONFIG_PATH}`, `${names.work}:${WORK_PATH}`],
        script: `set -e; if [ -f /old/pgsodium_root.key ]; then cp /old/pgsodium_root.key ${CONFIG_PATH}/pgsodium_root.key; chown postgres:postgres ${CONFIG_PATH}/pgsodium_root.key; chmod 600 ${CONFIG_PATH}/pgsodium_root.key; fi; chown postgres:postgres ${WORK_PATH}; chmod 700 ${WORK_PATH}`,
      })
      if (keys.exitCode !== 0) throw new Error(`The Vault key could not be carried over: ${keys.output.trim().slice(0, 300)}`)
    }

    await createCopy(
      names.next,
      databaseCopy({
        inspect: old,
        imageConfig: oldImage,
        image,
        name: names.next,
        volumes: { [DATA_PATH]: names.data, [CONFIG_PATH]: names.config, [WORK_PATH]: names.work },
        labels: { [LABEL_VERSION]: String(target), 'socket.role': 'db-next' },
        publish: false,
      })
    )
    // While it is built it must not come back by itself, and takes no place on the host
    await docker('POST', `/containers/${names.next}/update`, { RestartPolicy: { Name: 'no' } })
    step(`Starting Postgres ${target}`)
    await docker('POST', `/containers/${names.next}/start`)
    await waitHealthy(names.next, 300)

    let facts = firstFacts
    if (mode === 'upgrade') {
      step('Holding changes back in the old database')
      frozen = facts.databases.map((database) => database.name)
      await setFrozen(live, frozen, true)
      facts = await readFacts(live)
    }

    const started = Date.now()
    const reports = await copyEverything({ next: names.next, live, facts, step })
    const differences = reports.flatMap((report) =>
      report.differences.map((difference) => ({ database: report.database, ...difference }))
    )
    job.report = {
      seconds: Math.round((Date.now() - started) / 1000),
      sizeBytes: facts.sizeBytes,
      databases: reports.map(({ differences: _differences, ...rest }) => rest),
      differences: differences.slice(0, 50).map((difference) => ({
        ...difference,
        message: describeDifference(difference),
      })),
      differenceCount: differences.length,
    }
    if (differences.length) {
      throw new Error(
        `The copy does not match the old database in ${differences.length} place(s), so nothing was switched. First: ${describeDifference(differences[0])}`
      )
    }

    if (mode === 'trial') {
      step('Removing the trial copy')
      await cleanUp(names)
      job.done.push(job.step)
      job.step = 'The trial matched'
      job.state = 'done'
      job.finishedAt = new Date().toISOString()
      return
    }

    step(`Switching the project to Postgres ${target}`)
    // The new database also holds changes back until the switch is final
    await setFrozen(names.next, frozen, true)
    await stopContainer(names.next)
    await stopContainer(live)
    await docker('POST', `/containers/${live}/rename?name=${names.parked}`)
    switched = true
    await docker('POST', `/containers/${names.parked}/update`, { RestartPolicy: { Name: 'no' } })
    await createCopy(
      live,
      databaseCopy({
        inspect: old,
        imageConfig: oldImage,
        image,
        name: live,
        keepAliases: true,
        volumes: { [DATA_PATH]: names.data, [CONFIG_PATH]: names.config },
        labels: {
          [LABEL_VERSION]: String(target),
          [LABEL_FROM]: String(from),
          [LABEL_SWITCHED]: new Date().toISOString(),
        },
      })
    )
    await docker('POST', `/containers/${live}/start`)
    await waitHealthy(live, 300)
    const running = await sql(live, 'postgres', "select current_setting('server_version_num')")
    if (majorOfVersionNum(running.output) !== target) {
      throw new Error(`The new database answers as Postgres ${running.output.trim()}`)
    }

    // From here the switch is final: the half-built copy is what marks an unfinished one
    await removeContainer(names.next)
    committed = true
    step('Restarting the services of the project')
    try {
      await setFrozen(live, frozen, false)
      for (const name of await dependents()) {
        await docker('POST', `/containers/${name}/restart?t=20`, undefined, { allow: [404] })
      }
    } catch (error) {
      job.warning = `The upgrade is done, but a step after it failed: ${error.message}. Restart the project's services if something does not answer.`
    }
    job.done.push(job.step)
    job.step = `Running on Postgres ${target}`
    job.state = 'done'
    job.finishedAt = new Date().toISOString()
  } catch (error) {
    if (committed) {
      job.state = 'done'
      job.warning = error.message
      job.finishedAt = new Date().toISOString()
      return
    }
    job.state = 'failed'
    job.error = error.message
    job.failedAt = job.step
    job.finishedAt = new Date().toISOString()
    try {
      if (switched) await putOldBack(names, { removeNew: true })
      else await cleanUp(names)
      const liveNow = await inspectContainer(live)
      if (liveNow?.State?.Running && frozen.length) await setFrozen(live, frozen, false)
      job.leftAs = `The project runs on Postgres ${from} as before.`
    } catch (cleanupError) {
      job.leftAs = `Putting things back failed too: ${cleanupError.message}`
    }
  }
}

/** Stops the new database, gives the old one its name back and starts it. */
async function putOldBack(names, { removeNew }) {
  const parked = await inspectContainer(names.parked)
  if (!parked) throw new Error('The old database is no longer on this server')
  const live = await inspectContainer(names.live)
  const policy = live?.HostConfig?.RestartPolicy?.Name
    ? live.HostConfig.RestartPolicy
    : { Name: 'unless-stopped' }
  if (live) {
    await stopContainer(names.live)
    await removeContainer(names.live)
  }
  await removeContainer(names.next)
  await docker('POST', `/containers/${names.parked}/rename?name=${names.live}`)
  await docker('POST', `/containers/${names.live}/update`, { RestartPolicy: policy })
  await docker('POST', `/containers/${names.live}/start`)
  await waitHealthy(names.live, 300)
  const frozen = await frozenDatabases(names.live)
  if (frozen.length) await setFrozen(names.live, frozen, false)
  if (removeNew) for (const volume of [names.data, names.config, names.work]) await removeVolume(volume)
}

/**
 * Goes back to the old database after a finished upgrade. Everything written since the
 * switch is in the new database only and goes with it.
 */
export async function undoUpgrade({ live, dependents }) {
  if (upgradeRunning(live)) throw new UpgradeError(409, 'An upgrade of this database is still running')
  const state = await stateOf(live)
  if (!state) throw new UpgradeError(404, `There is no database container named ${live}`)
  if (!state.oldKept) throw new UpgradeError(409, 'The database from before the upgrade is no longer kept')
  const names = upgradeNames(live, state.upgradedFrom, state.major)
  const job = {
    state: 'running',
    mode: 'undo',
    from: state.major,
    to: state.upgradedFrom,
    step: `Going back to Postgres ${state.upgradedFrom}`,
    done: [],
    startedAt: new Date().toISOString(),
  }
  jobs.set(live, job)
  try {
    await putOldBack(names, { removeNew: true })
    for (const name of await dependents()) {
      await docker('POST', `/containers/${name}/restart?t=20`, undefined, { allow: [404] })
    }
    job.done.push(job.step)
    job.step = `Running on Postgres ${state.upgradedFrom} again`
    job.state = 'done'
  } catch (error) {
    job.state = 'failed'
    job.error = error.message
    throw new UpgradeError(500, `Going back failed: ${error.message}`)
  } finally {
    job.finishedAt = new Date().toISOString()
  }
  return job
}

/** Deletes the database from before the upgrade. After this there is no going back. */
export async function removeOld({ live }) {
  if (upgradeRunning(live)) throw new UpgradeError(409, 'An upgrade of this database is still running')
  const state = await stateOf(live)
  if (!state) throw new UpgradeError(404, `There is no database container named ${live}`)
  if (!state.oldKept) return { removed: false }
  const names = upgradeNames(live, state.upgradedFrom, state.major)
  const parked = await inspectContainer(names.parked)
  const used = new Set((state.info.Mounts || []).map((mount) => mount.Name).filter(Boolean))
  const volumes = [volumeAt(parked, DATA_PATH), volumeAt(parked, CONFIG_PATH), names.work].filter(
    // Never a volume the running database uses
    (volume) => volume && !used.has(volume)
  )
  await removeContainer(names.parked)
  for (const volume of volumes) await removeVolume(volume)
  return { removed: true, volumes }
}

/**
 * Tidies up after an upgrade that was cut off, for example by a restart of this service.
 * Run when no upgrade of this database is running.
 */
export async function settleUpgrade(live) {
  if (upgradeRunning(live)) return { settled: false }
  const candidates = []
  const liveInfo = await inspectContainer(live)
  for (const from of [15, 16, 17]) {
    for (const to of [17]) {
      if (from >= to) continue
      const names = upgradeNames(live, from, to)
      const [next, parked] = [await inspectContainer(names.next), await inspectContainer(names.parked)]
      if (next || (parked && !liveInfo)) candidates.push({ names, next, parked })
    }
  }
  const found = candidates[0]
  if (!found) {
    // Cut off right after the switch became final: the new database still holds changes back
    if (liveInfo?.State?.Running && liveInfo.Config?.Labels?.[LABEL_FROM]) {
      const frozen = await frozenDatabases(live)
      if (frozen.length) {
        await setFrozen(live, frozen, false)
        return { settled: true, action: 'changes allowed again' }
      }
    }
    return { settled: false }
  }
  const { names, next, parked } = found
  if (parked && (!liveInfo || next)) {
    // Cut off in the middle of the switch: the old database is whole, the new one is not final
    await putOldBack(names, { removeNew: true })
    return { settled: true, action: 'old database put back' }
  }
  // Cut off while the copy was built: the old database still runs
  await cleanUp(names)
  if (liveInfo?.State?.Running) {
    const frozen = await frozenDatabases(live)
    if (frozen.length) await setFrozen(live, frozen, false)
  }
  return { settled: true, action: 'unfinished copy removed' }
}

/** The names of everything an upgrade may have left for a database, to remove with its project. */
export function upgradeLeftovers(live) {
  const containers = new Set()
  const volumes = new Set()
  for (const from of [15, 16]) {
    const names = upgradeNames(live, from, 17)
    containers.add(names.next).add(names.parked)
    volumes.add(names.data).add(names.config).add(names.work)
  }
  return { containers: [...containers], volumes: [...volumes] }
}
