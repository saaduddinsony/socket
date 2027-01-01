<?php

namespace Socket\Core\Sql;

/** The part of the parser that reads statements which change the schema. */
final class DdlParser extends Parser
{
    public function __construct(string $sql, array $tokens, int $at)
    {
        $this->sql = $sql;
        $this->tokens = $tokens;
        $this->at = $at;
    }

    public function run(int &$at): array
    {
        $node = $this->parseDdl();
        $at = $this->at;

        return $node;
    }

    private function parseDdl(): array
    {
        $token = $this->peek();
        $word = $token[0] === 'id' ? $token[1] : '';
        switch ($word) {
            case 'create':
                return $this->parseCreate();
            case 'alter':
                return $this->parseAlter();
            case 'drop':
                return $this->parseDrop();
            case 'grant':
            case 'revoke':
                return $this->parseGrant();
            case 'comment':
                return $this->parseComment();
            case 'do':
                $this->at++;
                $language = 'plpgsql';
                if ($this->takeWord('language')) {
                    $language = $this->parseName();
                }
                $body = $this->parseString();
                if ($this->takeWord('language')) {
                    $language = $this->parseName();
                }

                return ['k' => 'do', 'body' => $body, 'language' => $language];
            case 'truncate':
                $this->at++;
                $this->takeWord('table');
                $tables = [];
                do {
                    $this->takeWord('only');
                    $tables[] = $this->parseQualified();
                } while ($this->takeOp(','));
                $restart = $this->takeWord('restart', 'identity');
                $this->takeWord('continue', 'identity');
                $cascade = $this->takeWord('cascade');
                $this->takeWord('restrict');

                return ['k' => 'truncate', 'tables' => $tables, 'restart' => $restart, 'cascade' => $cascade];
            case 'notify':
                $this->skipRest();

                return ['k' => 'nothing', 'what' => 'notify'];
            case 'set':
            case 'reset':
                $text = substr($this->sql, $token[2]);
                $this->at++;
                $local = $this->takeWord('local');
                $local || $this->takeWord('session');
                $path = null;
                $who = $this->takeWord('authorization') ? 'role' : strtolower((string) $this->peek()[1]);
                if ($word === 'reset' && in_array($who, ['all', 'role'], true)) {
                    $this->skipRest();

                    return ['k' => 'set', 'text' => $text, 'search_path' => null, 'name' => $who === 'all' ? null : 'role', 'value' => null, 'local' => false];
                }
                if ($word === 'set' && in_array($who, ['role', 'request'], true) || str_starts_with($who, 'request.')) {
                    $name = $who === 'role' ? 'role' : '';
                    if ($name === '' || $this->isWord('role')) {
                        $name = strtolower($this->next()[1]);
                    }
                    while ($this->takeOp('.')) {
                        $name .= '.'.strtolower($this->next()[1]);
                    }
                    $this->takeOp('=') || $this->takeWord('to');
                    $value = $this->next()[1];
                    $this->skipRest();

                    return ['k' => 'set', 'text' => $text, 'search_path' => null, 'name' => $name, 'value' => $value === 'default' ? null : $value, 'local' => $local];
                }
                if ($this->takeWord('search_path')) {
                    $this->takeOp('=') || $this->takeWord('to');
                    $path = [];
                    while ($this->peek()[0] !== 'end' && ! $this->isOp(';')) {
                        $value = $this->next();
                        if ($value[0] !== 'op' && $value[1] !== '') {
                            $path[] = $value[1];
                        }
                    }
                }
                $this->skipRest();

                return ['k' => 'set', 'text' => $text, 'search_path' => $path, 'name' => '', 'value' => null, 'local' => false];
            case 'begin':
            case 'commit':
            case 'start':
            case 'end':
                $this->skipRest();

                return ['k' => 'nothing', 'what' => in_array($word, ['commit', 'end'], true) ? 'end' : 'transaction'];
            case 'rollback':
                throw SqlError::unsupported('ROLLBACK inside a script');
            case 'analyze':
            case 'vacuum':
            case 'reindex':
                $this->skipRest();

                return ['k' => 'nothing', 'what' => $word];
            case 'refresh':
                $this->skipRest();

                return ['k' => 'nothing', 'what' => 'refresh'];
        }
        $this->unexpected('a statement');
    }

    private function skipRest(): void
    {
        while ($this->peek()[0] !== 'end' && ! $this->isOp(';')) {
            $this->at++;
        }
    }

    private function parseString(): string
    {
        $token = $this->next();
        if ($token[0] !== 'str') {
            $this->at--;
            $this->unexpected('text in quotes');
        }

        return $token[1];
    }

    // ------------------------------------------------------------------ create

    private function parseCreate(): array
    {
        $start = $this->at;
        $this->expectWord('create');
        $replace = $this->takeWord('or', 'replace');
        if ($this->takeWord('temp') || $this->takeWord('temporary')) {
            throw SqlError::unsupported('A temporary table');
        }
        $this->takeWord('unlogged');
        if ($this->takeWord('table')) {
            return $this->parseCreateTable();
        }
        if ($this->takeWord('schema')) {
            $exists = $this->takeWord('if', 'not', 'exists');
            $name = $this->parseName();
            if ($this->takeWord('authorization')) {
                $this->parseName();
            }

            return ['k' => 'create_schema', 'name' => $name, 'if' => $exists];
        }
        if ($this->takeWord('policy')) {
            return $this->parseCreatePolicy();
        }
        if ($this->takeWord('type')) {
            $name = $this->parseQualified();
            $this->expectWord('as');
            if ($this->takeWord('enum')) {
                $this->expectOp('(');
                $values = [];
                if (! $this->isOp(')')) {
                    do {
                        $values[] = $this->parseString();
                    } while ($this->takeOp(','));
                }
                $this->expectOp(')');

                return ['k' => 'create_enum', 'name' => $name, 'values' => $values];
            }
            $this->expectOp('(');
            $fields = [];
            do {
                $field = $this->parseName();
                $fields[$field] = $this->parseType();
            } while ($this->takeOp(','));
            $this->expectOp(')');

            return ['k' => 'create_composite', 'name' => $name, 'fields' => $fields];
        }
        if ($this->isWord('function') || $this->isWord('procedure')) {
            return $this->parseCreateFunction($start, $replace);
        }
        if ($this->isWord('trigger') || $this->isWords('constraint', 'trigger')) {
            $this->takeWord('constraint');

            return $this->parseCreateTrigger($start, $replace);
        }
        if ($this->takeWord('materialized', 'view')) {
            return $this->parseCreateView($start, $replace, true);
        }
        if ($this->isWord('view') || $this->isWords('recursive', 'view')) {
            if ($this->takeWord('recursive')) {
                throw SqlError::unsupported('CREATE RECURSIVE VIEW');
            }
            $this->at++;

            return $this->parseCreateView($start, $replace, false);
        }
        $unique = $this->takeWord('unique');
        if ($this->takeWord('index')) {
            return $this->parseCreateIndex($start, $unique);
        }
        if ($this->takeWord('extension')) {
            $this->takeWord('if', 'not', 'exists');
            $name = $this->parseName();
            $schema = null;
            while ($this->peek()[0] !== 'end' && ! $this->isOp(';')) {
                if ($this->takeWord('schema')) {
                    $schema = $this->parseName();
                } else {
                    $this->at++;
                }
            }

            return ['k' => 'create_extension', 'name' => $name, 'schema' => $schema];
        }
        if ($this->takeWord('sequence')) {
            $exists = $this->takeWord('if', 'not', 'exists');
            $name = $this->parseQualified();
            $start = 1;
            while ($this->peek()[0] !== 'end' && ! $this->isOp(';')) {
                if ($this->takeWord('start')) {
                    $this->takeWord('with');
                    $start = (int) $this->next()[1];
                } else {
                    $this->at++;
                }
            }

            return ['k' => 'create_sequence', 'name' => $name, 'if' => $exists, 'start' => $start];
        }
        if ($this->takeWord('publication')) {
            $name = $this->parseName();
            $tables = [];
            if ($this->takeWord('for', 'table')) {
                do {
                    $this->takeWord('only');
                    $tables[] = $this->parseQualified();
                } while ($this->takeOp(','));
            }
            $this->skipRest();

            return ['k' => 'publication', 'name' => $name, 'do' => 'create', 'tables' => $tables];
        }
        foreach (['role', 'user', 'group'] as $word) {
            if ($this->isWord($word)) {
                throw SqlError::unsupported('CREATE ROLE');
            }
        }
        if ($this->isWord('domain')) {
            throw SqlError::unsupported('A domain type');
        }
        $this->unexpected('TABLE, FUNCTION, POLICY or another thing to create');
    }

    private function parseCreateTable(): array
    {
        $exists = $this->takeWord('if', 'not', 'exists');
        $name = $this->parseQualified();
        $node = ['k' => 'create_table', 'name' => $name, 'if' => $exists, 'columns' => [], 'constraints' => [], 'as' => null];
        if ($this->takeWord('as')) {
            $node['as'] = $this->parseQuery();

            return $node;
        }
        $this->expectOp('(');
        if (! $this->isOp(')')) {
            do {
                if ($this->isTableConstraint()) {
                    $node['constraints'][] = $this->parseTableConstraint();
                } elseif ($this->isWord('like')) {
                    $this->next();
                    $like = ['name' => $this->parseQualified(), 'with' => []];
                    while ($this->isWord('including') || $this->isWord('excluding')) {
                        $adds = $this->next()[1] === 'including';
                        $part = $this->next()[1];
                        $parts = $part === 'all' ? ['defaults', 'constraints', 'identity', 'generated', 'indexes', 'comments'] : [$part];
                        $like['with'] = $adds ? [...$like['with'], ...$parts] : array_diff($like['with'], $parts);
                    }
                    $node['like'][] = $like;
                } else {
                    $node['columns'][] = $this->parseColumn($node['constraints']);
                }
            } while ($this->takeOp(','));
        }
        $this->expectOp(')');
        if ($this->isWord('inherits') || $this->isWords('partition', 'by')) {
            throw SqlError::unsupported('A table in parts (INHERITS, PARTITION BY)');
        }
        if ($this->takeWord('with')) {
            $this->expectOp('(');
            while (! $this->takeOp(')')) {
                $this->next();
            }
        }
        if ($this->takeWord('tablespace')) {
            $this->parseName();
        }

        return $node;
    }

    private function isTableConstraint(): bool
    {
        return $this->isWord('constraint') || $this->isWords('primary', 'key')
            || (($this->isWord('unique') || $this->isWord('check')) && ($this->isOp('(', 1) || $this->isWord('nulls', 1)))
            || $this->isWords('foreign', 'key') || $this->isWord('exclude');
    }

    private function parseTableConstraint(): array
    {
        $name = $this->takeWord('constraint') ? $this->parseName() : null;
        if ($this->takeWord('primary', 'key')) {
            $constraint = ['t' => 'pk', 'name' => $name, 'columns' => $this->parseNames()];
        } elseif ($this->takeWord('unique')) {
            if ($this->takeWord('nulls')) {
                $distinct = ! $this->takeWord('not');
                $this->expectWord('distinct');
                if (! $distinct) {
                    throw SqlError::unsupported('UNIQUE NULLS NOT DISTINCT');
                }
            }
            $constraint = ['t' => 'unique', 'name' => $name, 'columns' => $this->parseNames()];
        } elseif ($this->takeWord('check')) {
            $constraint = ['t' => 'check', 'name' => $name, 'expr' => $this->parseBracketed()];
            $this->takeWord('no', 'inherit');
        } elseif ($this->takeWord('foreign', 'key')) {
            $columns = $this->parseNames();
            $constraint = ['t' => 'fk', 'name' => $name, 'columns' => $columns] + $this->parseReferences();
        } else {
            throw SqlError::unsupported('An EXCLUDE constraint');
        }
        $this->takeWord('not', 'valid');
        $this->parseDeferrable();

        return $constraint;
    }

    private function parseDeferrable(): void
    {
        while (true) {
            if ($this->takeWord('deferrable') || $this->takeWord('not', 'deferrable') || $this->takeWord('initially', 'deferred') || $this->takeWord('initially', 'immediate')) {
                continue;
            }

            return;
        }
    }

    /** An expression in brackets, as the text a person wrote */
    private function parseBracketed(): string
    {
        $this->expectOp('(');
        $start = $this->at;
        $this->parseExpr();
        $text = $this->textFrom($start);
        $this->expectOp(')');

        return $text;
    }

    private function parseReferences(): array
    {
        $this->expectWord('references');
        $table = $this->parseQualified();
        $columns = $this->isOp('(') ? $this->parseNames() : null;
        $node = ['ref' => $table, 'refcols' => $columns, 'delete' => 'no action', 'update' => 'no action'];
        while (true) {
            if ($this->takeWord('match')) {
                $this->next();
            } elseif ($this->takeWord('on', 'delete')) {
                $node['delete'] = $this->parseKeyAction();
            } elseif ($this->takeWord('on', 'update')) {
                $node['update'] = $this->parseKeyAction();
            } else {
                return $node;
            }
        }
    }

    private function parseKeyAction(): string
    {
        foreach ([['no', 'action'], ['restrict'], ['cascade'], ['set', 'null'], ['set', 'default']] as $words) {
            if ($this->takeWord(...$words)) {
                return implode(' ', $words);
            }
        }
        $this->unexpected('CASCADE, RESTRICT, SET NULL, SET DEFAULT or NO ACTION');
    }

    private function parseColumn(array &$constraints): array
    {
        $name = $this->parseName();
        $type = $this->parseType();
        $column = ['name' => $name, 'type' => $type, 'nullable' => true, 'default' => null, 'identity' => null, 'generated' => null];
        while (true) {
            $constraint = $this->takeWord('constraint') ? $this->parseName() : null;
            if ($this->takeWord('not', 'null')) {
                $column['nullable'] = false;
            } elseif ($this->takeWord('null')) {
                $column['nullable'] = true;
            } elseif ($this->takeWord('default')) {
                $start = $this->at;
                $this->parseExpr(6);
                $column['default'] = $this->textFrom($start);
            } elseif ($this->takeWord('primary', 'key')) {
                $constraints[] = ['t' => 'pk', 'name' => $constraint, 'columns' => [$name]];
                $column['nullable'] = false;
            } elseif ($this->takeWord('unique')) {
                $constraints[] = ['t' => 'unique', 'name' => $constraint, 'columns' => [$name]];
            } elseif ($this->takeWord('check')) {
                $constraints[] = ['t' => 'check', 'name' => $constraint, 'expr' => $this->parseBracketed(), 'column' => $name];
                $this->takeWord('no', 'inherit');
            } elseif ($this->isWord('references')) {
                $constraints[] = ['t' => 'fk', 'name' => $constraint, 'columns' => [$name]] + $this->parseReferences();
            } elseif ($this->takeWord('generated')) {
                $always = $this->takeWord('always');
                if (! $always) {
                    $this->expectWord('by', 'default');
                    $this->takeWord('on', 'null');
                }
                $this->expectWord('as');
                if ($this->takeWord('identity')) {
                    $column['identity'] = $always ? 'always' : 'by default';
                    $column['nullable'] = false;
                    if ($this->takeOp('(')) {
                        while (! $this->takeOp(')')) {
                            if ($this->takeWord('start')) {
                                $this->takeWord('with');
                                $column['start'] = (int) $this->next()[1];
                            } else {
                                $this->next();
                            }
                        }
                    }
                } else {
                    $column['generated'] = $this->parseBracketed();
                    $this->takeWord('stored') || $this->takeWord('virtual');
                }
            } elseif ($this->takeWord('collate')) {
                $this->parseQualified();
            } elseif ($this->isWord('deferrable') || $this->isWord('initially') || $this->isWords('not', 'deferrable')) {
                $this->parseDeferrable();
            } else {
                break;
            }
        }
        if (preg_match('/^(small|big)?serial$/', $type)) {
            $column['type'] = ['smallserial' => 'smallint', 'serial' => 'integer', 'bigserial' => 'bigint'][$type];
            $column['identity'] = 'by default';
            $column['nullable'] = false;
        }

        return $column;
    }

    private function parseCreatePolicy(): array
    {
        $name = $this->parseName();
        $this->expectWord('on');
        $table = $this->parseQualified();
        $node = ['k' => 'create_policy', 'name' => $name, 'table' => $table, 'action' => 'all', 'roles' => [], 'permissive' => true, 'using' => null, 'check' => null];
        if ($this->takeWord('as')) {
            $kind = $this->parseName();
            if (! in_array($kind, ['permissive', 'restrictive'], true)) {
                $this->unexpected();
            }
            $node['permissive'] = $kind === 'permissive';
        }
        if ($this->takeWord('for')) {
            $action = $this->next()[1];
            if (! in_array($action, ['all', 'select', 'insert', 'update', 'delete'], true)) {
                $this->at--;
                $this->unexpected('ALL, SELECT, INSERT, UPDATE or DELETE');
            }
            $node['action'] = $action;
        }
        if ($this->takeWord('to')) {
            $node['roles'] = $this->parseRoles();
        }
        $this->parseConditions($node);

        return $node;
    }

    /** @return list<string> */
    private function parseRoles(): array
    {
        $roles = [];
        do {
            $role = $this->next();
            if (! in_array($role[0], ['id', 'qid'], true)) {
                $this->at--;
                $this->unexpected('a role');
            }
            $roles[] = $role[1];
        } while ($this->takeOp(','));

        return in_array('public', $roles, true) ? [] : array_values(array_unique($roles));
    }

    private function parseConditions(array &$node): void
    {
        if ($this->takeWord('using')) {
            $node['using'] = $this->parseRule();
        }
        if ($this->takeWord('with', 'check')) {
            $node['check'] = $this->parseRule();
        }
    }

    /** "using (select is_admin())", as packages before 40 wrote it into backups and bundles, is read as "using ((select is_admin()))" */
    private function parseRule(): string
    {
        if (! $this->isOp('(') || ! $this->isWord('select', 1)) {
            return $this->parseBracketed();
        }
        $start = $this->at;
        $this->parseExpr();

        return $this->textFrom($start);
    }

    private function parseCreateIndex(int $start, bool $unique): array
    {
        $this->takeWord('concurrently');
        $exists = $this->takeWord('if', 'not', 'exists');
        $name = $this->isWord('on') ? null : $this->parseQualified()[1];
        $this->expectWord('on');
        $this->takeWord('only');
        $table = $this->parseQualified();
        $method = $this->takeWord('using') ? $this->parseName() : 'btree';
        $this->expectOp('(');
        $columns = [];
        do {
            $from = $this->at;
            $e = $this->parseExpr();
            $text = $this->textFrom($from);
            $e = $e['k'] === 'collate' ? $e['e'] : $e;
            // An operator class, as in (embedding vector_cosine_ops)
            $class = in_array($this->peek()[0], ['id', 'qid'], true) && ! $this->isWord('asc') && ! $this->isWord('desc') && ! $this->isWord('nulls') ? $this->parseName() : null;
            $desc = $this->takeWord('desc');
            $this->takeWord('asc');
            if ($this->takeWord('nulls')) {
                $this->next();
            }
            $columns[] = ['name' => $e['k'] === 'col' && count($e['p']) === 1 ? $e['p'][0] : null, 'expr' => $text, 'desc' => $desc, 'class' => $class];
        } while ($this->takeOp(','));
        $this->expectOp(')');
        $include = $this->takeWord('include') ? $this->parseNames() : [];
        if ($this->takeWord('with')) {
            $this->expectOp('(');
            while (! $this->takeOp(')')) {
                $this->next();
            }
        }
        $where = null;
        if ($this->takeWord('where')) {
            $from = $this->at;
            $this->parseExpr();
            $where = $this->textFrom($from);
        }

        return ['k' => 'create_index', 'name' => $name, 'if' => $exists, 'table' => $table, 'unique' => $unique, 'method' => $method, 'columns' => $columns, 'where' => $where, 'include' => $include];
    }

    private function parseCreateView(int $start, bool $replace, bool $materialized): array
    {
        $exists = $this->takeWord('if', 'not', 'exists');
        $name = $this->parseQualified();
        $columns = $this->isOp('(') ? $this->parseNames() : null;
        $options = [];
        if ($this->takeWord('with')) {
            $this->expectOp('(');
            $said = '';
            while (! $this->takeOp(')')) {
                $said .= $this->next()[1];
            }
            // Here every view asks for the rights of its reader. What else is said is kept for the way to another install.
            preg_match_all('/(?:^|,)(security_barrier|check_option)(?:=(\w+))?(?=,|$)/', strtolower($said), $found, PREG_SET_ORDER);
            $options = array_map(fn ($one) => "{$one[1]}=".($one[2] ?? 'true'), $found);
        }
        $this->expectWord('as');
        $from = $this->at;
        $query = $this->parseQuery();
        $text = $this->textFrom($from);
        if ($this->takeWord('with')) {
            $how = $this->takeWord('local') ? 'local' : ($this->takeWord('cascaded') || $this->isWord('check') ? 'cascaded' : null);
            $how === null || $options[] = "check_option={$how}";
            $this->takeWord('no', 'data') || $this->takeWord('data') || $this->skipRest();
        }

        return ['k' => 'create_view', 'name' => $name, 'columns' => $columns, 'q' => $query, 'sql' => $text, 'replace' => $replace, 'if' => $exists, 'materialized' => $materialized, 'options' => $options];
    }

    private function parseCreateFunction(int $start, bool $replace): array
    {
        $procedure = $this->next()[1] === 'procedure';
        $name = $this->parseQualified();
        $node = [
            'k' => 'create_function', 'name' => $name, 'replace' => $replace, 'procedure' => $procedure, 'args' => [], 'returns' => $procedure ? 'void' : null,
            'setof' => false, 'table' => null, 'language' => 'sql', 'body' => null, 'definer' => false, 'volatile' => 'volatile', 'strict' => false,
        ];
        $this->expectOp('(');
        if (! $this->isOp(')')) {
            do {
                $node['args'][] = $this->parseArgument();
            } while ($this->takeOp(','));
        }
        $this->expectOp(')');
        if ($this->takeWord('returns')) {
            if ($this->takeWord('table')) {
                $this->expectOp('(');
                $node['table'] = [];
                do {
                    $column = $this->parseName();
                    $node['table'][] = ['name' => $column, 'type' => $this->parseType()];
                } while ($this->takeOp(','));
                $this->expectOp(')');
                $node['returns'] = 'record';
                $node['setof'] = true;
            } else {
                $node['setof'] = $this->takeWord('setof');
                $node['returns'] = $this->parseType();
            }
        }
        while ($this->peek()[0] !== 'end' && ! $this->isOp(';')) {
            if ($this->takeWord('language')) {
                $token = $this->next();
                $node['language'] = strtolower($token[1]);
            } elseif ($this->takeWord('as')) {
                $node['body'] = $this->parseString();
                if ($this->takeOp(',')) {
                    throw SqlError::unsupported('A function in C');
                }
            } elseif ($this->takeWord('immutable') || $this->takeWord('stable')) {
                $node['volatile'] = $this->tokens[$this->at - 1][1];
            } elseif ($this->takeWord('volatile')) {
                $node['volatile'] = 'volatile';
            } elseif ($this->takeWord('security', 'definer') || $this->takeWord('external', 'security', 'definer')) {
                $node['definer'] = true;
            } elseif ($this->takeWord('security', 'invoker') || $this->takeWord('external', 'security', 'invoker')) {
                $node['definer'] = false;
            } elseif ($this->takeWord('strict') || $this->takeWord('returns', 'null', 'on', 'null', 'input')) {
                $node['strict'] = true;
            } elseif ($this->takeWord('called', 'on', 'null', 'input') || $this->takeWord('leakproof') || $this->takeWord('not', 'leakproof')) {
                continue;
            } elseif ($this->takeWord('parallel') || $this->takeWord('cost') || $this->takeWord('rows') || $this->takeWord('support')) {
                $this->next();
            } elseif ($this->takeWord('window')) {
                throw SqlError::unsupported('A window function of your own');
            } elseif ($this->takeWord('set')) {
                $this->parseSetting();
            } elseif ($this->takeWord('return')) {
                $from = $this->at;
                $this->parseExpr();
                $node['body'] = 'select '.$this->textFrom($from);
            } else {
                $this->unexpected('an option of the function');
            }
        }
        if ($node['body'] === null) {
            throw new SqlError('The function has no body', '42P13');
        }
        $node['sql'] = $this->textFrom($start);

        return $node;
    }

    private function parseArgument(): array
    {
        $mode = 'in';
        foreach (['inout', 'in', 'out', 'variadic'] as $word) {
            if ($this->isWord($word) && ! $this->isOp(',', 1) && ! $this->isOp(')', 1)) {
                $this->at++;
                $mode = $word === 'in' && $this->takeWord('out') ? 'inout' : $word;
                break;
            }
        }
        // A name is optional: `f(integer)` and `f(a integer)` are both allowed
        $mark = $this->at;
        $name = null;
        $type = null;
        try {
            $type = $this->parseType();
            $alone = $this->isOp(',') || $this->isOp(')') || $this->isWord('default') || $this->isOp('=');
        } catch (SqlError) {
            $alone = false;
        }
        if (! $alone) {
            $this->at = $mark;
            $name = $this->parseName();
            $type = $this->parseType();
        }
        $default = null;
        if ($this->takeWord('default') || $this->takeOp('=')) {
            $from = $this->at;
            $this->parseExpr();
            $default = $this->textFrom($from);
        }

        return ['name' => $name, 'type' => $type, 'mode' => $mode, 'default' => $default];
    }

    private function parseCreateTrigger(int $start, bool $replace): array
    {
        $this->expectWord('trigger');
        $name = $this->parseName();
        $node = ['k' => 'create_trigger', 'name' => $name, 'replace' => $replace, 'events' => [], 'columns' => [], 'each' => 'statement', 'when' => null, 'args' => []];
        if ($this->takeWord('before')) {
            $node['timing'] = 'before';
        } elseif ($this->takeWord('after')) {
            $node['timing'] = 'after';
        } elseif ($this->takeWord('instead', 'of')) {
            throw SqlError::unsupported('An INSTEAD OF trigger');
        } else {
            $this->unexpected('BEFORE or AFTER');
        }
        do {
            $event = $this->next()[1];
            if (! in_array($event, ['insert', 'update', 'delete', 'truncate'], true)) {
                $this->at--;
                $this->unexpected('INSERT, UPDATE or DELETE');
            }
            $node['events'][] = $event;
            if ($event === 'update' && $this->takeWord('of')) {
                do {
                    $node['columns'][] = $this->parseName();
                } while ($this->takeOp(','));
            }
        } while ($this->takeWord('or'));
        $this->expectWord('on');
        $node['table'] = $this->parseQualified();
        $this->parseDeferrable();
        if ($this->isWord('referencing')) {
            throw SqlError::unsupported('A trigger with REFERENCING');
        }
        if ($this->takeWord('for')) {
            $this->takeWord('each');
            $node['each'] = $this->next()[1];
        }
        if ($this->takeWord('when')) {
            $node['when'] = $this->parseBracketed();
        }
        $this->expectWord('execute');
        $this->takeWord('function') || $this->expectWord('procedure');
        $node['function'] = $this->parseQualified();
        $this->expectOp('(');
        while (! $this->isOp(')')) {
            $node['args'][] = $this->next()[1];
            $this->takeOp(',');
        }
        $this->expectOp(')');
        $node['sql'] = $this->textFrom($start);

        return $node;
    }

    // ------------------------------------------------------------------ alter

    private function parseAlter(): array
    {
        $this->expectWord('alter');
        if ($this->takeWord('table')) {
            return $this->parseAlterTable();
        }
        if ($this->takeWord('policy')) {
            $name = $this->parseName();
            $this->expectWord('on');
            $table = $this->parseQualified();
            $node = ['k' => 'alter_policy', 'name' => $name, 'table' => $table, 'rename' => null, 'roles' => null, 'using' => null, 'check' => null];
            if ($this->takeWord('rename', 'to')) {
                $node['rename'] = $this->parseName();

                return $node;
            }
            if ($this->takeWord('to')) {
                $node['roles'] = $this->parseRoles();
            }
            $this->parseConditions($node);

            return $node;
        }
        if ($this->takeWord('trigger')) {
            $name = $this->parseName();
            $this->expectWord('on');
            $table = $this->parseQualified();
            $this->takeWord('rename', 'to') || throw SqlError::unsupported('This change to a trigger');

            return ['k' => 'trigger_rename', 'name' => $name, 'table' => $table, 'to' => $this->parseName()];
        }
        if ($this->takeWord('publication')) {
            $name = $this->parseName();
            $do = $this->next()[1];
            if ($do === 'owner') {
                $this->skipRest();

                return ['k' => 'nothing', 'what' => 'publication'];
            }
            if (! in_array($do, ['add', 'drop', 'set'], true)) {
                throw SqlError::unsupported('This change to a publication');
            }
            if (! $this->takeWord('table')) {
                $this->skipRest();

                return ['k' => 'nothing', 'what' => 'publication'];
            }
            $tables = [];
            do {
                $this->takeWord('only');
                $tables[] = $this->parseQualified();
                if ($this->isOp('(')) {
                    $this->parseNames();
                }
            } while ($this->takeOp(','));

            return ['k' => 'publication', 'name' => $name, 'do' => $do, 'tables' => $tables];
        }
        if ($this->takeWord('type')) {
            $name = $this->parseQualified();
            if ($this->takeWord('add', 'value')) {
                $exists = $this->takeWord('if', 'not', 'exists');
                $value = $this->parseString();
                $place = null;
                if ($this->isWord('before') || $this->isWord('after')) {
                    $place = [$this->next()[1], $this->parseString()];
                }

                return ['k' => 'enum_add', 'name' => $name, 'value' => $value, 'if' => $exists, 'place' => $place];
            }
            if ($this->takeWord('rename', 'to')) {
                return ['k' => 'enum_rename', 'name' => $name, 'to' => $this->parseName()];
            }
            if ($this->takeWord('rename', 'value')) {
                $from = $this->parseString();
                $this->expectWord('to');

                return ['k' => 'enum_rename_value', 'name' => $name, 'from' => $from, 'to' => $this->parseString()];
            }
            if ($this->takeWord('owner')) {
                $this->skipRest();

                return ['k' => 'nothing', 'what' => 'owner'];
            }
        }
        if ($this->takeWord('index')) {
            $exists = $this->takeWord('if', 'exists');
            $name = $this->parseQualified();
            $this->expectWord('rename', 'to');

            return ['k' => 'index_rename', 'name' => $name, 'to' => $this->parseName(), 'if' => $exists];
        }
        if ($this->takeWord('schema')) {
            $name = $this->parseName();
            if ($this->takeWord('rename', 'to')) {
                return ['k' => 'schema_rename', 'name' => $name, 'to' => $this->parseName()];
            }
            $this->skipRest();

            return ['k' => 'nothing', 'what' => 'owner'];
        }
        if ($this->isWord('view') || $this->isWords('materialized', 'view')) {
            $this->takeWord('materialized');
            $this->at++;
            $exists = $this->takeWord('if', 'exists');
            $name = $this->parseQualified();
            if ($this->takeWord('rename', 'to')) {
                return ['k' => 'view_rename', 'name' => $name, 'to' => $this->parseName(), 'if' => $exists];
            }
            $this->skipRest();

            return ['k' => 'nothing', 'what' => 'view'];
        }
        if ($this->takeWord('default', 'privileges')) {
            $schema = null;
            while (! $this->isWord('grant') && ! $this->isWord('revoke') && $this->peek()[0] !== 'end') {
                if ($this->takeWord('in', 'schema')) {
                    $schema = $this->parseName();
                } else {
                    $this->at++;
                }
            }
            $grant = $this->parseGrant();
            $grant['default'] = true;
            $grant['schemas'] = $schema === null ? [] : [$schema];

            return $grant;
        }
        if ($this->takeWord('function') || $this->takeWord('procedure') || $this->takeWord('routine')) {
            return $this->parseAlterFunction();
        }
        foreach (['sequence', 'extension', 'role', 'database'] as $word) {
            if ($this->isWord($word)) {
                $text = substr($this->sql, $this->peek()[2]);
                $this->skipRest();
                if (preg_match('/\b(owner\s+to|owned\s+by|set\s+search_path)\b/i', $text) || in_array($word, ['role', 'database'], true)) {
                    return ['k' => 'nothing', 'what' => 'owner'];
                }
                throw SqlError::unsupported('ALTER '.strtoupper($word));
            }
        }
        $this->unexpected('TABLE, POLICY, TYPE or another thing to change');
    }

    private function parseAlterFunction(): array
    {
        $node = ['k' => 'alter_function', 'name' => $this->parseQualified(), 'types' => null, 'to' => null, 'schema' => null, 'definer' => null, 'volatile' => null];
        if ($this->takeOp('(')) {
            $node['types'] = [];
            while (! $this->takeOp(')')) {
                $argument = $this->parseArgument();
                if ($argument['mode'] !== 'out') {
                    $node['types'][] = $argument['type'];
                }
                $this->takeOp(',');
            }
        }
        while ($this->peek()[0] !== 'end' && ! $this->isOp(';')) {
            if ($this->takeWord('rename', 'to')) {
                $node['to'] = $this->parseName();
            } elseif ($this->takeWord('set', 'schema')) {
                $node['schema'] = $this->parseName();
            } elseif ($this->takeWord('owner', 'to') || $this->takeWord('reset') || $this->takeWord('cost') || $this->takeWord('rows')) {
                $this->next();
            } elseif ($this->takeWord('external')) {
                continue;
            } elseif ($this->takeWord('security')) {
                $node['definer'] = $this->next()[1] === 'definer';
            } elseif ($this->isWord('immutable') || $this->isWord('stable') || $this->isWord('volatile')) {
                $node['volatile'] = $this->next()[1];
            } elseif ($this->takeWord('not', 'leakproof') || $this->takeWord('leakproof') || $this->takeWord('restrict')) {
                continue;
            } elseif ($this->takeWord('parallel')) {
                $this->next();
            } elseif ($this->takeWord('set')) {
                $this->parseSetting();
            } else {
                throw SqlError::unsupported('This change to a function');
            }
        }

        return $node;
    }

    private function parseSetting(): void
    {
        $this->parseName();
        while ($this->takeOp('.')) {
            $this->parseName();
        }
        if ($this->takeWord('from', 'current')) {
            return;
        }
        $this->takeOp('=') || $this->expectWord('to');
        do {
            if (! in_array($this->peek()[0], ['str', 'id', 'qid', 'num'], true)) {
                $this->unexpected('a value');
            }
            $this->at++;
        } while ($this->takeOp(','));
    }

    private function parseAlterTable(): array
    {
        $exists = $this->takeWord('if', 'exists');
        $this->takeWord('only');
        $name = $this->parseQualified();
        $node = ['k' => 'alter_table', 'name' => $name, 'if' => $exists, 'do' => []];
        do {
            $node['do'][] = $this->parseTableChange();
        } while ($this->takeOp(','));

        return $node;
    }

    private function parseTableChange(): array
    {
        if ($this->takeWord('rename')) {
            if ($this->takeWord('to')) {
                return ['a' => 'rename', 'to' => $this->parseName()];
            }
            if ($this->takeWord('constraint')) {
                $from = $this->parseName();
                $this->expectWord('to');

                return ['a' => 'rename_constraint', 'from' => $from, 'to' => $this->parseName()];
            }
            $this->takeWord('column');
            $from = $this->parseName();
            $this->expectWord('to');

            return ['a' => 'rename_column', 'from' => $from, 'to' => $this->parseName()];
        }
        if ($this->takeWord('add')) {
            if ($this->isTableConstraint()) {
                return ['a' => 'add_constraint', 'c' => $this->parseTableConstraint()];
            }
            $this->takeWord('column');
            $exists = $this->takeWord('if', 'not', 'exists');
            $constraints = [];
            $column = $this->parseColumn($constraints);

            return ['a' => 'add_column', 'column' => $column, 'constraints' => $constraints, 'if' => $exists];
        }
        if ($this->takeWord('drop')) {
            if ($this->takeWord('constraint')) {
                $exists = $this->takeWord('if', 'exists');
                $name = $this->parseName();
                $cascade = $this->takeWord('cascade');
                $this->takeWord('restrict');

                return ['a' => 'drop_constraint', 'name' => $name, 'if' => $exists, 'cascade' => $cascade];
            }
            $this->takeWord('column');
            $exists = $this->takeWord('if', 'exists');
            $name = $this->parseName();
            $cascade = $this->takeWord('cascade');
            $this->takeWord('restrict');

            return ['a' => 'drop_column', 'name' => $name, 'if' => $exists, 'cascade' => $cascade];
        }
        if ($this->takeWord('alter')) {
            $this->takeWord('column');
            $name = $this->parseName();
            if ($this->takeWord('set', 'default')) {
                $from = $this->at;
                $this->parseExpr();

                return ['a' => 'set_default', 'name' => $name, 'default' => $this->textFrom($from)];
            }
            if ($this->takeWord('drop', 'default')) {
                return ['a' => 'set_default', 'name' => $name, 'default' => null];
            }
            if ($this->takeWord('set', 'not', 'null')) {
                return ['a' => 'set_nullable', 'name' => $name, 'nullable' => false];
            }
            if ($this->takeWord('drop', 'not', 'null')) {
                return ['a' => 'set_nullable', 'name' => $name, 'nullable' => true];
            }
            if ($this->takeWord('type') || $this->takeWord('set', 'data', 'type')) {
                $type = $this->parseType();
                $using = null;
                if ($this->takeWord('collate')) {
                    $this->parseQualified();
                }
                if ($this->takeWord('using')) {
                    $from = $this->at;
                    $this->parseExpr();
                    $using = $this->textFrom($from);
                }

                return ['a' => 'set_type', 'name' => $name, 'type' => $type, 'using' => $using];
            }
            if ($this->takeWord('add', 'generated')) {
                $always = $this->takeWord('always');
                $always || $this->expectWord('by', 'default');
                $this->expectWord('as', 'identity');
                if ($this->takeOp('(')) {
                    while (! $this->takeOp(')')) {
                        $this->next();
                    }
                }

                return ['a' => 'set_identity', 'name' => $name, 'identity' => $always ? 'always' : 'by default'];
            }
            if ($this->takeWord('drop', 'identity')) {
                $this->takeWord('if', 'exists');

                return ['a' => 'set_identity', 'name' => $name, 'identity' => null];
            }
            if ($this->takeWord('set', 'generated')) {
                $always = $this->takeWord('always');
                $always || $this->expectWord('by', 'default');

                return ['a' => 'set_identity', 'name' => $name, 'identity' => $always ? 'always' : 'by default'];
            }
            if ($this->takeWord('set', 'statistics') || $this->takeWord('set', 'storage')) {
                $this->takeOp('-');
                $this->next();

                return ['a' => 'nothing'];
            }
            throw SqlError::unsupported('This change to a column');
        }
        if ($this->takeWord('enable', 'row', 'level', 'security')) {
            return ['a' => 'rls', 'on' => true];
        }
        if ($this->takeWord('disable', 'row', 'level', 'security')) {
            return ['a' => 'rls', 'on' => false];
        }
        if ($this->takeWord('force', 'row', 'level', 'security') || $this->takeWord('no', 'force', 'row', 'level', 'security')) {
            return ['a' => 'nothing'];
        }
        if ($this->isWord('enable') || $this->isWord('disable')) {
            $on = $this->next()[1] === 'enable';
            $this->takeWord('always') || $this->takeWord('replica');
            $this->expectWord('trigger');

            return ['a' => 'trigger', 'on' => $on, 'name' => $this->next()[1]];
        }
        if ($this->takeWord('owner', 'to') || $this->takeWord('replica', 'identity') || $this->takeWord('validate', 'constraint')) {
            $this->next();
            if ($this->takeWord('index')) {
                $this->parseName();
            }

            return ['a' => 'nothing'];
        }
        if ($this->takeWord('set', 'schema')) {
            return ['a' => 'set_schema', 'to' => $this->parseName()];
        }
        if ($this->takeWord('set') || $this->takeWord('reset')) {
            $this->expectOp('(');
            while (! $this->takeOp(')')) {
                $this->next();
            }

            return ['a' => 'nothing'];
        }
        throw SqlError::unsupported('This change to a table');
    }

    // ------------------------------------------------------------------ drop, grant, comment

    private function parseDrop(): array
    {
        $this->expectWord('drop');
        $kind = $this->next()[1];
        if ($kind === 'materialized') {
            $this->expectWord('view');
            $kind = 'view';
        }
        if (! in_array($kind, ['table', 'view', 'schema', 'type', 'function', 'procedure', 'policy', 'trigger', 'index', 'extension', 'sequence', 'publication', 'routine'], true)) {
            throw SqlError::unsupported('DROP '.strtoupper($kind));
        }
        $this->takeWord('concurrently');
        $exists = $this->takeWord('if', 'exists');
        $node = ['k' => 'drop', 'kind' => $kind, 'if' => $exists, 'names' => [], 'cascade' => false];
        if ($kind === 'policy' || $kind === 'trigger') {
            $name = $this->parseName();
            $this->expectWord('on');
            $node['names'][] = [null, $name];
            $node['table'] = $this->parseQualified();
        } else {
            do {
                $name = $this->parseQualified();
                if (in_array($kind, ['function', 'procedure', 'routine'], true) && $this->takeOp('(')) {
                    $types = [];
                    if (! $this->isOp(')')) {
                        do {
                            $argument = $this->parseArgument();
                            if ($argument['mode'] !== 'out') {
                                $types[] = $argument['type'];
                            }
                        } while ($this->takeOp(','));
                    }
                    $this->expectOp(')');
                    $name[2] = $types;
                }
                $node['names'][] = $name;
            } while ($this->takeOp(','));
        }
        $node['cascade'] = $this->takeWord('cascade');
        $this->takeWord('restrict');

        return $node;
    }

    private function parseGrant(): array
    {
        $grant = $this->next()[1] === 'grant';
        if (! $grant) {
            $this->takeWord('grant', 'option', 'for');
        }
        $privileges = [];
        do {
            $privilege = $this->next()[1];
            if ($privilege === 'all') {
                $this->takeWord('privileges');
            }
            $columns = $this->isOp('(') ? $this->parseNames() : null;
            $privileges[] = ['name' => $privilege, 'columns' => $columns];
        } while ($this->takeOp(','));
        $node = ['k' => 'grant', 'grant' => $grant, 'privileges' => $privileges, 'on' => 'table', 'names' => [], 'schemas' => [], 'roles' => [], 'default' => false];
        if (! $this->takeWord('on')) {
            // `grant role to role`: nothing to do, there are no roles of your own
            $this->skipRest();

            return ['k' => 'nothing', 'what' => 'grant'];
        }
        if ($this->takeWord('all')) {
            $what = rtrim($this->next()[1], 's');
            $node['on'] = $what === 'routine' ? 'function' : $what;
            if ($this->takeWord('in', 'schema')) {
                do {
                    $node['schemas'][] = $this->parseName();
                } while ($this->takeOp(','));
            }
        } elseif (in_array($this->peek()[1], ['tables', 'sequences', 'functions', 'routines', 'types', 'schemas'], true) && $this->peek()[0] === 'id') {
            $what = rtrim($this->next()[1], 's');
            $node['on'] = $what === 'routine' ? 'function' : $what;
        } else {
            foreach (['table', 'schema', 'sequence', 'function', 'procedure', 'routine', 'type', 'database', 'language', 'foreign'] as $word) {
                if ($this->takeWord($word)) {
                    $node['on'] = in_array($word, ['procedure', 'routine'], true) ? 'function' : $word;
                    break;
                }
            }
            do {
                $name = $this->parseQualified();
                if ($node['on'] === 'function' && $this->takeOp('(')) {
                    $types = [];
                    if (! $this->isOp(')')) {
                        do {
                            $types[] = $this->parseArgument()['type'];
                        } while ($this->takeOp(','));
                    }
                    $this->expectOp(')');
                    $name[2] = $types;
                }
                $node['names'][] = $name;
            } while ($this->takeOp(','));
        }
        $this->takeWord($grant ? 'to' : 'from') || $this->unexpected($grant ? 'TO' : 'FROM');
        do {
            $this->takeWord('group');
            $role = $this->next();
            $node['roles'][] = $role[1];
        } while ($this->takeOp(','));
        $this->takeWord('with', 'grant', 'option');
        $this->takeWord('cascade');
        $this->takeWord('restrict');

        return $node;
    }

    private function parseComment(): array
    {
        $this->expectWord('comment', 'on');
        $kind = $this->next()[1];
        $name = null;
        if ($kind === 'table' || $kind === 'view') {
            $name = $this->parseQualified();
        } elseif ($kind === 'schema') {
            $name = $this->parseName();
        } elseif ($kind === 'column') {
            $name = [$this->parseName()];
            while ($this->takeOp('.')) {
                $name[] = $this->parseName();
            }
        }
        while (! $this->isWord('is')) {
            if ($this->next()[0] === 'end') {
                $this->unexpected('IS');
            }
        }
        $this->at++;
        $text = $this->takeWord('null') ? null : $this->parseString();

        return ['k' => 'comment', 'on' => $kind, 'name' => $name, 'text' => $text];
    }
}
