<?php

namespace Socket\Core\Schema;

use Socket\Core\Db\Db;
use Socket\Core\Db\DbError;
use Socket\Core\Support\Json;

/** Keeps the catalog. On MySQL as one document in a table, on Postgres by asking the database. */
final class Store
{
    public function __construct(private Db $db, private string $prefix) {}

    private function table(): string
    {
        return $this->db->mysql ? Db::quote($this->prefix.'socket__catalog') : '"socket"."catalog"';
    }

    public function exists(): bool
    {
        try {
            $this->db->value("select version from {$this->table()} where id = 1");

            return true;
        } catch (DbError) {
            return false;
        }
    }

    public function create(): void
    {
        if ($this->db->mysql) {
            $this->db->run("create table if not exists {$this->table()} (id tinyint primary key, version bigint not null, doc longtext not null, updated_at datetime not null) engine=InnoDB default charset=utf8mb4 row_format=dynamic");
        } else {
            $this->db->run('create schema if not exists socket');
            $this->db->run("create table if not exists {$this->table()} (id smallint primary key, version bigint not null, doc text not null, updated_at timestamptz not null)");
        }
        if ($this->db->value("select count(*) from {$this->table()}") == 0) {
            $this->db->run("insert into {$this->table()} (id, version, doc, updated_at) values (1, 1, ?, ?)", [Json::encode((new Catalog)->toArray()), gmdate('Y-m-d H:i:s')]);
        }
    }

    public function load(bool $lock = false): Catalog
    {
        $row = $this->db->one("select version, doc from {$this->table()} where id = 1".($lock ? ' for update' : ''));
        $catalog = Catalog::fromArray(Json::arrays($row['doc'] ?? null), (int) ($row['version'] ?? 0));
        if (! $this->db->mysql) {
            (new Postgres($this->db))->fill($catalog);
        }

        return $catalog;
    }

    public function save(Catalog $catalog): void
    {
        $catalog->version++;
        $data = $catalog->toArray();
        if (! $this->db->mysql) {
            // Postgres itself knows the rest
            $data = array_intersect_key($data, array_flip(['grants', 'stored', 'policies', 'functions', 'step']));
        }
        $this->db->run("update {$this->table()} set version = ?, doc = ?, updated_at = ? where id = 1", [$catalog->version, Json::encode($data), gmdate('Y-m-d H:i:s')]);
    }
}
