<?php

namespace Socket\Core\Sql;

/** The names an expression can see: the tables of its query, then variables, then the query around it. */
final class Scope
{
    /** @var array<string,array{sql:string,cols:array<string,string>,exprs?:array<string,string>}> */
    public array $tables = [];

    /** @var array<string,array{type:string,value?:mixed,sql?:string,constant?:bool,record?:array}> */
    public array $vars = [];

    /** @var array<string,X> names given in the select list, for ORDER BY and GROUP BY */
    public array $outputs = [];

    /** The function that this is a part of, and its own arguments: they may be written as function.argument */
    public ?string $function = null;

    /** @var array<string,array> */
    public array $own = [];

    public function __construct(public ?Scope $parent = null) {}

    /** @param array<string,string> $columns name => type */
    public function table(string $alias, array $columns, ?string $sql = null): self
    {
        $this->tables[$alias] = ['sql' => $sql ?? '"'.str_replace('"', '""', $alias).'"', 'cols' => $columns];

        return $this;
    }
}
