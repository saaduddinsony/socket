<?php

namespace Socket\Core\Support;

use Socket\Core\Project;
use Socket\Core\Sql\SqlError;

/** Secrets that functions and jobs use, as Supabase's vault keeps them. The database only holds them sealed. */
final class Vault
{
    public function __construct(private Project $project) {}

    public function create(string $secret, ?string $name, string $description): string
    {
        $id = Uuid::v4();
        $this->free($name, $id);
        $now = Time::now();
        $this->project->db->run($this->project->sql('insert into {vault.secrets} (id, name, description, secret, created_at, updated_at) values (?, ?, ?, ?, ?, ?)'),
            [$id, $name, $description, Seal::close($this->project, 'vault', $secret), $now, $now]);

        return $id;
    }

    public function update(string $id, ?string $secret, ?string $name, ?string $description): void
    {
        $id = Uuid::normal($id) ?? throw new SqlError("invalid input syntax for type uuid: \"{$id}\"", '22P02');
        $this->free($name, $id);
        $set = array_filter(['secret' => $secret === null ? null : Seal::close($this->project, 'vault', $secret), 'name' => $name, 'description' => $description], fn ($value) => $value !== null);
        $set['updated_at'] = Time::now();
        $this->project->db->run($this->project->sql('update {vault.secrets} set '.implode(', ', array_map(fn ($column) => "{$column} = ?", array_keys($set))).' where id = ?'), [...array_values($set), $id]);
    }

    private function free(?string $name, string $id): void
    {
        if ($name !== null && $this->project->db->value($this->project->sql('select count(*) from {vault.secrets} where name = ? and id <> ?'), [$name, $id]) > 0) {
            throw new SqlError('duplicate key value violates unique constraint "secrets_name_idx"', '23505', "Key (name)=({$name}) already exists.");
        }
    }

    /** @return list<array<string,?string>> every secret, opened */
    public function all(): array
    {
        return array_map(
            fn ($row) => $row + ['decrypted_secret' => Seal::open($this->project, 'vault', $row['secret'])],
            $this->project->db->all($this->project->sql('select id, name, description, secret, created_at, updated_at from {vault.secrets} order by created_at')),
        );
    }
}
