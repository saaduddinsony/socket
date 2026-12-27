<?php

namespace Socket\Core\Schema;

use Socket\Core\Db\Db;
use Socket\Core\Db\DbError;
use Socket\Core\Support\Json;

/** Keeps the catalog as one document in a table. On Postgres it is a copy, made again when the database changed. */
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
            // In a transaction of its own: on Postgres a query that fails ends the one around it
            $this->db->transaction(fn () => $this->db->value("select version from {$this->table()} where id = 1"), 1);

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

        return $this->db->mysql ? $catalog : $this->check($catalog);
    }

    /** Whoever has the database's password can change it without Socket. Then it is read again, and closed again. */
    private function check(Catalog $catalog): Catalog
    {
        $postgres = new Postgres($this->db);
        if ($postgres->print() === $catalog->print) {
            return $catalog;
        }
        if ($this->db->reading) {
            $postgres->fill($catalog);

            return $catalog;
        }

        return $this->db->transaction(function () use ($postgres) {
            $row = $this->db->one("select version, doc from {$this->table()} where id = 1 for update");
            $catalog = Catalog::fromArray(Json::arrays($row['doc'] ?? null), (int) ($row['version'] ?? 0));
            if ($postgres->print() !== $catalog->print) {
                $postgres->fill($catalog);
                $postgres->close($catalog);
                $catalog->print = $postgres->print();
                $this->save($catalog);
            }

            return $catalog;
        });
    }

    public function save(Catalog $catalog): void
    {
        $catalog->version++;
        $this->db->run("update {$this->table()} set version = ?, doc = ?, updated_at = ? where id = 1", [$catalog->version, Json::encode($catalog->toArray()), gmdate('Y-m-d H:i:s')]);
    }
}
