<?php

namespace Socket\Core\Schema;

use Socket\Core\Sql\SqlError;
use Socket\Core\Sql\Types;

/**
 * GRANT and REVOKE for the roles of an app. Neither database has these roles, so the catalog
 * keeps what they may do. Needs $catalog and $system, and the methods key() and columnMust().
 */
trait Rights
{
    private function grant(array $node): void
    {
        $roles = [];
        foreach ($node['roles'] as $role) {
            if ($role === 'public') {
                array_push($roles, 'anon', 'authenticated', 'public');
            } elseif (in_array($role, ['anon', 'authenticated'], true)) {
                $roles[] = $role;
            }
        }
        if ($node['default']) {
            $this->grantDefaults($node, $roles);

            return;
        }
        if ($node['on'] === 'schema' && array_intersect(array_column($node['privileges'], 'name'), ['usage', 'all']) !== []) {
            // Nothing here asks for it, because only the schemas of the API answer. An install that this one moves to does.
            $roles = array_values(array_intersect(['anon', 'authenticated'], $roles));
            foreach ($node['names'] as $name) {
                $has = $this->catalog->usage[$name[1]] ?? ['anon', 'authenticated'];
                $this->catalog->usage[$name[1]] = array_values($node['grant'] ? array_unique([...$has, ...$roles]) : array_diff($has, $roles));
            }
        }
        if ($roles === [] || in_array($node['on'], ['schema', 'sequence', 'type', 'database', 'language', 'foreign'], true)) {
            return;
        }
        if ($node['on'] === 'function') {
            $this->grantFunctions($node, $roles);

            return;
        }
        $keys = array_map(fn ($name) => $this->key($name), $node['names']);
        foreach ($node['schemas'] as $schema) {
            array_push($keys, ...array_map(fn ($table) => "{$table['schema']}.{$table['name']}", $this->catalog->of($schema)));
        }
        $wanted = $columns = [];
        foreach ($node['privileges'] as $privilege) {
            $names = $privilege['name'] === 'all' ? Catalog::TABLE_RIGHTS : [$privilege['name']];
            if ($privilege['columns'] === null) {
                $wanted = [...$wanted, ...$names];
            } else {
                foreach (array_intersect(['select', 'insert', 'update'], $names) as $name) {
                    $columns[$name] = [...$columns[$name] ?? [], ...$privilege['columns']];
                }
            }
        }
        $wanted = array_values(array_intersect(Catalog::TABLE_RIGHTS, $wanted));
        foreach ($keys as $key) {
            if (! isset($this->catalog->tables[$key])) {
                throw new SqlError('relation "'.$key.'" does not exist', '42P01');
            }
            $schema = $this->catalog->tables[$key]['schema'];
            if (Catalog::isClosed($schema) && ! $this->system) {
                continue;
            }
            foreach (array_diff($roles, ['public']) as $role) {
                $has = $this->catalog->grants[$key][$role] ?? [];
                $this->catalog->grants[$key][$role] = array_values($node['grant'] ? array_unique([...$has, ...$wanted]) : array_diff($has, $wanted));
                // A right taken from the whole table is gone from its columns too
                $single = $node['grant'] ? $this->catalog->columnGrants[$key][$role] ?? [] : array_diff_key($this->catalog->columnGrants[$key][$role] ?? [], array_flip($wanted));
                foreach ($columns as $right => $names) {
                    foreach ($names as $name) {
                        $this->columnMust($this->catalog->tables[$key], $name);
                    }
                    $single[$right] = array_values($node['grant'] ? array_unique([...$single[$right] ?? [], ...$names]) : array_diff($single[$right] ?? [], $names));
                }
                $this->catalog->columnGrants[$key][$role] = array_filter($single);
                $this->catalog->columnGrants[$key] = array_filter($this->catalog->columnGrants[$key]);
                $this->catalog->columnGrants = array_filter($this->catalog->columnGrants);
            }
        }
    }

    /** ALTER DEFAULT PRIVILEGES: what tables and functions made from now on give away */
    private function grantDefaults(array $node, array $roles): void
    {
        foreach ($node['schemas'] ?: $this->catalog->ownSchemas() as $schema) {
            if ($node['on'] === 'function') {
                $has = $this->catalog->defaultCallers($schema);
                $this->catalog->defaults[$schema]['function'] = array_values($node['grant'] ? array_unique([...$has, ...$roles]) : array_diff($has, $roles));
            } elseif ($node['on'] === 'table') {
                $names = array_column($node['privileges'], 'name');
                $wanted = in_array('all', $names, true) ? Catalog::TABLE_RIGHTS : array_intersect(Catalog::TABLE_RIGHTS, $names);
                $rights = $this->catalog->defaultRights($schema);
                foreach (array_diff($roles, ['public']) as $role) {
                    $rights[$role] = array_values(array_intersect(Catalog::TABLE_RIGHTS, $node['grant'] ? [...$rights[$role] ?? [], ...$wanted] : array_diff($rights[$role] ?? [], $wanted)));
                }
                $this->catalog->defaults[$schema]['table'] = $rights;
            }
        }
    }

    private function grantFunctions(array $node, array $roles): void
    {
        foreach ($this->catalog->functions as $key => $overloads) {
            $schema = explode('.', $key, 2)[0];
            foreach ($overloads as $index => $function) {
                $hit = in_array($schema, $node['schemas'], true);
                foreach ($node['names'] as $name) {
                    $hit = $hit || ($this->key($name) === $key && (! isset($name[2]) || $this->sameArgs($function, $name[2])));
                }
                if ($hit) {
                    $has = $function['grants'];
                    $this->catalog->functions[$key][$index]['grants'] = array_values($node['grant'] ? array_unique([...$has, ...$roles]) : array_diff($has, $roles));
                }
            }
        }
        foreach ($node['names'] as $name) {
            if (! isset($this->catalog->functions[$this->key($name)]) && ! Catalog::isClosed($name[0] ?? 'public')) {
                throw new SqlError("function {$name[1]} does not exist", '42883');
            }
        }
    }

    private function sameArgs(array $function, array $types): bool
    {
        $own = array_values(array_map(fn ($arg) => Types::base($arg['type']), array_filter($function['args'], fn ($arg) => $arg['mode'] !== 'out')));

        return $own === array_values(array_map(Types::base(...), $types));
    }
}
