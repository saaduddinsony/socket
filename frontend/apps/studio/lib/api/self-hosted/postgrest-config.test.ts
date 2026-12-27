import { describe, expect, it } from 'vitest'

import {
  parseSchemaList,
  postgrestSettingsSql,
  settingsFromRoleConfig,
  validatePostgrestSettings,
} from './postgrest-config'
import { SettingsError } from './project-settings'

const base = { schemas: ['public', 'storage'], extraSearchPath: ['public'], maxRows: 0 }
const existing = ['public', 'storage', 'graphql_public', 'pgmq_public', 'app-data']

describe('Data API settings', () => {
  it('reads a list the way PostgREST does', () => {
    expect(parseSchemaList(' public, storage ,,public')).toEqual(['public', 'storage'])
    expect(parseSchemaList(['a', ' b '])).toEqual(['a', 'b'])
    expect(parseSchemaList(undefined)).toEqual([])
  })

  it('shows the start values while the database holds no setting', () => {
    expect(settingsFromRoleConfig(['statement_timeout=8s'], base)).toEqual(base)
    expect(settingsFromRoleConfig(null, base)).toEqual(base)
  })

  it('lets the database win over the start values', () => {
    expect(
      settingsFromRoleConfig(
        [
          'statement_timeout=8s',
          'pgrst.db_schemas=public, pgmq_public',
          'pgrst.db_extra_search_path=public, extensions',
          'pgrst.db_max_rows=500',
        ],
        base
      )
    ).toEqual({
      schemas: ['public', 'pgmq_public'],
      extraSearchPath: ['public', 'extensions'],
      maxRows: 500,
    })
  })

  it('keeps what a request leaves out', () => {
    expect(validatePostgrestSettings({ maxRows: 100 }, base, existing)).toEqual({
      ...base,
      maxRows: 100,
    })
  })

  it('refuses a schema that does not exist, because the Data API would stop answering', () => {
    expect(() => validatePostgrestSettings({ schemas: 'public, gone' }, base, existing)).toThrow(
      /"gone" does not exist/
    )
  })

  it('refuses an empty list, which would not close the Data API', () => {
    expect(() => validatePostgrestSettings({ schemas: '' }, base, existing)).toThrow(SettingsError)
  })

  it('refuses names that would not survive the list or the SQL', () => {
    for (const name of ["a'b", 'a b', 'a;b', 'a"b']) {
      expect(() =>
        validatePostgrestSettings({ schemas: ['public', name] }, base, [...existing, name])
      ).toThrow(/cannot be used/)
    }
  })

  it('takes a row limit from 0 to a million', () => {
    for (const maxRows of [-1, 1.5, 1_000_001, 'many']) {
      expect(() => validatePostgrestSettings({ maxRows }, base, existing)).toThrow(/row limit/)
    }
    expect(validatePostgrestSettings({ maxRows: 0 }, base, existing).maxRows).toBe(0)
  })

  it('writes the settings on the role PostgREST connects as and tells it to read them', () => {
    const sql = postgrestSettingsSql({
      schemas: ['public', 'app-data'],
      extraSearchPath: ['public'],
      maxRows: 250,
    })
    expect(sql).toContain(`ALTER ROLE authenticator SET pgrst.db_schemas = 'public, app-data';`)
    expect(sql).toContain(`ALTER ROLE authenticator SET pgrst.db_max_rows = '250';`)
    expect(sql).toContain(`NOTIFY pgrst, 'reload config';`)
    expect(sql).toContain(`NOTIFY pgrst, 'reload schema';`)
  })

  it('removes the row limit instead of setting it to 0, which would return no rows', () => {
    const sql = postgrestSettingsSql({ ...base, maxRows: 0 })
    expect(sql).toContain('ALTER ROLE authenticator RESET pgrst.db_max_rows;')
    expect(sql).not.toContain('pgrst.db_max_rows =')
  })
})
