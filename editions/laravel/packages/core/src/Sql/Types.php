<?php

namespace Socket\Core\Sql;

/** What Socket knows about Postgres types: their full names, and the plain kind each one is. */
final class Types
{
    private const ALIASES = [
        'int' => 'integer', 'int4' => 'integer', 'int2' => 'smallint', 'int8' => 'bigint', 'bool' => 'boolean',
        'float4' => 'real', 'float8' => 'double precision', 'float' => 'double precision', 'decimal' => 'numeric', 'dec' => 'numeric',
        'varchar' => 'character varying', 'char' => 'character', 'bpchar' => 'character',
        'timestamptz' => 'timestamp with time zone', 'timetz' => 'time with time zone',
        'serial4' => 'serial', 'serial8' => 'bigserial', 'serial2' => 'smallserial',
    ];

    /** The type as Postgres's format_type prints it */
    public static function canonical(string $type): string
    {
        $type = trim($type);
        if (! preg_match('/^([^(\[]+)(\([^)]*\))?(.*)$/s', $type, $m)) {
            return $type;
        }
        $base = trim($m[1]);
        $size = str_replace(' ', '', $m[2]);
        $rest = $m[3];
        if ($base === 'timestamptz' || $base === 'timetz') {
            return ($base === 'timetz' ? 'time' : 'timestamp').$size.' with time zone'.$rest;
        }
        if ($base === 'bpchar' && $size === '') {
            // Of any length, unlike char. pg_dump writes a default such as 'EUR'::bpchar
            return $base.$rest;
        }
        $base = self::ALIASES[$base] ?? $base;
        if ($base === 'character' && $size === '') {
            $size = '(1)';
        }
        if ($base === 'numeric' && preg_match('/^\((\d+)\)$/', $size, $p)) {
            $size = "({$p[1]},0)";
        }

        return $base.$size.$rest;
    }

    /** The element type of an array type, or null */
    /** The name in Postgres's own catalog, such as "int8" */
    public static function short(string $type): string
    {
        $base = self::base($type);

        return ['integer' => 'int4', 'smallint' => 'int2', 'bigint' => 'int8', 'boolean' => 'bool', 'double precision' => 'float8', 'real' => 'float4', 'character varying' => 'varchar', 'character' => 'bpchar',
            'timestamp with time zone' => 'timestamptz', 'timestamp without time zone' => 'timestamp', 'time without time zone' => 'time', 'time with time zone' => 'timetz'][$base] ?? $base;
    }

    public static function element(string $type): ?string
    {
        return str_ends_with($type, '[]') ? substr($type, 0, -2) : null;
    }

    public static function base(string $type): string
    {
        return trim(preg_replace('/\([^)]*\)/', '', $type));
    }

    /** @return list<int> the numbers in brackets */
    public static function size(string $type): array
    {
        return preg_match('/\(([\d,\s-]+)\)/', $type, $m) ? array_map('intval', explode(',', $m[1])) : [];
    }

    /**
     * What kind of value it is. One of: int num bool text uuid json date time ts tstz interval bytes vector array,
     * or other.
     */
    public static function kind(string $type): string
    {
        if (str_ends_with($type, '[]')) {
            return 'array';
        }

        return match (self::base($type)) {
            'smallint', 'integer', 'bigint', 'oid' => 'int',
            'numeric', 'real', 'double precision', 'money' => 'num',
            'boolean' => 'bool',
            'text', 'character varying', 'character', 'bpchar', 'name', 'citext', 'inet', 'cidr', 'macaddr', 'unknown', 'regclass', 'xml', 'ltree' => 'text',
            'uuid' => 'uuid',
            'json', 'jsonb' => 'json',
            'date' => 'date',
            'time', 'time without time zone', 'time with time zone' => 'time',
            'timestamp', 'timestamp without time zone' => 'ts',
            'timestamp with time zone' => 'tstz',
            'interval' => 'interval',
            'bytea' => 'bytes',
            'vector', 'halfvec' => 'vector',
            default => 'other',
        };
    }

    /** The type as the project bundle names it, for every edition */
    public static function neutral(string $type, bool $enum = false): string
    {
        if ($enum) {
            return 'enum';
        }

        return match (self::base($type)) {
            'text', 'character varying', 'character', 'bpchar', 'citext', 'name' => 'text',
            'smallint', 'integer' => 'integer',
            'bigint' => 'bigint',
            'numeric' => 'decimal',
            'real', 'double precision' => 'float',
            'boolean' => 'boolean',
            'uuid' => 'uuid',
            'json', 'jsonb' => 'json',
            'date' => 'date',
            'time without time zone', 'time with time zone' => 'time',
            'timestamp without time zone', 'timestamp with time zone' => 'datetime',
            'bytea' => 'bytes',
            default => 'other',
        };
    }

    /** The Postgres type of a type in a bundle */
    public static function fromNeutral(string $neutral): string
    {
        return [
            'text' => 'text', 'integer' => 'integer', 'bigint' => 'bigint', 'decimal' => 'numeric', 'float' => 'double precision',
            'boolean' => 'boolean', 'uuid' => 'uuid', 'json' => 'jsonb', 'date' => 'date', 'time' => 'time without time zone',
            'datetime' => 'timestamp with time zone', 'bytes' => 'bytea',
        ][$neutral] ?? $neutral;
    }
}
