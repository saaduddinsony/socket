<?php

namespace Socket\Core\Pl;

use Socket\Core\Sql\Parser;
use Socket\Core\Sql\SqlError;

/**
 * Reads a PL/pgSQL body. The whole body is read when the function is made, so one that uses
 * something unknown is found out then, and not in the middle of a request.
 */
final class PlParser extends Parser
{
    public static function body(string $sql): array
    {
        $parser = new self($sql);
        $block = $parser->parseBlock();
        $parser->takeOp(';');
        $parser->expectEnd();

        return $block;
    }

    private function parseBlock(): array
    {
        $label = $this->parseLabel();
        $block = ['s' => 'block', 'label' => $label, 'vars' => [], 'do' => [], 'catch' => []];
        if ($this->takeWord('declare')) {
            while (! $this->isWord('begin')) {
                if ($this->takeWord('declare')) {
                    continue;
                }
                $block['vars'][] = $this->parseDeclaration();
            }
        }
        $this->expectWord('begin');
        $block['do'] = $this->parseList(['end', 'exception']);
        if ($this->takeWord('exception')) {
            while ($this->takeWord('when')) {
                $conditions = [];
                do {
                    $name = $this->parseName();
                    if ($name === 'sqlstate') {
                        $name = $this->next()[1];
                    }
                    $conditions[] = $name;
                } while ($this->takeWord('or'));
                $this->expectWord('then');
                $block['catch'][] = ['when' => $conditions, 'do' => $this->parseList(['when', 'end'])];
            }
        }
        $this->expectWord('end');
        if ($label !== null && $this->isWord($label)) {
            $this->at++;
        }

        return $block;
    }

    private function parseLabel(): ?string
    {
        if (! $this->takeOp('<<')) {
            return null;
        }
        $label = $this->parseName();
        $this->expectOp('>>');

        return $label;
    }

    private function parseDeclaration(): array
    {
        $name = $this->parseName();
        if ($this->isWord('alias')) {
            throw SqlError::unsupported('ALIAS');
        }
        $constant = $this->takeWord('constant');
        if ($this->isWord('cursor') || $this->isWord('refcursor')) {
            throw SqlError::unsupported('A cursor');
        }
        $start = $this->at;
        $type = $this->parseRowType() ?? $this->parseType();
        $notNull = $this->takeWord('not', 'null');
        $default = null;
        if ($this->takeWord('default') || $this->takeOp(':=') || $this->takeOp('=')) {
            $default = $this->parseExpr();
        }
        $this->expectOp(';');

        return ['name' => $name, 'type' => $type, 'default' => $default, 'constant' => $constant, 'notNull' => $notNull];
    }

    /** `table%rowtype` and `table.column%type` */
    private function parseRowType(): ?array
    {
        $names = [];
        for ($i = 0; ; $i += 2) {
            if (! in_array($this->peek($i)[0], ['id', 'qid'], true)) {
                return null;
            }
            $names[] = $this->peek($i)[1];
            if (! $this->isOp('.', $i + 1)) {
                break;
            }
        }
        if (! $this->isOp('%', $i + 1) || ! in_array($this->peek($i + 2)[1], ['rowtype', 'type'], true)) {
            return null;
        }
        $what = $this->peek($i + 2)[1];
        $this->at += $i + 3;

        return [$what, $names];
    }

    /** @param list<string> $until @return list<array> */
    private function parseList(array $until): array
    {
        $list = [];
        while (true) {
            $token = $this->peek();
            if ($token[0] === 'end') {
                $this->unexpected('END');
            }
            if ($token[0] === 'id' && in_array($token[1], $until, true)) {
                return $list;
            }
            $list[] = $this->parseStep();
        }
    }

    private function parseStep(): array
    {
        $token = $this->peek();
        $word = $token[0] === 'id' ? $token[1] : '';
        if ($token[0] === 'op' && $token[1] === '<<') {
            $label = $this->parseLabel();
            $step = $this->parseStep();
            $step['label'] = $label;

            return $step;
        }
        switch ($word) {
            case 'declare':
            case 'begin':
                $block = $this->parseBlock();
                $this->expectOp(';');

                return $block;
            case 'null':
                $this->at++;
                $this->expectOp(';');

                return ['s' => 'nothing'];
            case 'if':
                return $this->parseIf();
            case 'case':
                return $this->parseCaseStep();
            case 'loop':
                $this->at++;

                return ['s' => 'loop', 'label' => null, 'do' => $this->parseLoopBody()];
            case 'while':
                $this->at++;
                $condition = $this->parseExpr();
                $this->expectWord('loop');

                return ['s' => 'while', 'label' => null, 'if' => $condition, 'do' => $this->parseLoopBody()];
            case 'for':
                return $this->parseFor();
            case 'foreach':
                $this->at++;
                $name = $this->parseName();
                $this->expectWord('in', 'array');
                $list = $this->parseExpr();
                $this->expectWord('loop');

                return ['s' => 'foreach', 'label' => null, 'var' => $name, 'in' => $list, 'do' => $this->parseLoopBody()];
            case 'exit':
            case 'continue':
                $this->at++;
                $label = in_array($this->peek()[0], ['id', 'qid'], true) && ! $this->isWord('when') ? $this->parseName() : null;
                $condition = $this->takeWord('when') ? $this->parseExpr() : null;
                $this->expectOp(';');

                return ['s' => $word, 'to' => $label, 'if' => $condition];
            case 'return':
                return $this->parseReturn();
            case 'raise':
                return $this->parseRaise();
            case 'assert':
                $this->at++;
                $condition = $this->parseExpr();
                $message = $this->takeOp(',') ? $this->parseExpr() : null;
                $this->expectOp(';');

                return ['s' => 'assert', 'if' => $condition, 'message' => $message];
            case 'perform':
                $this->at++;
                $query = (new self('select '.$this->restOfStep()))->parseQuery();

                return ['s' => 'sql', 'q' => $query, 'perform' => true];
            case 'get':
                $this->at++;
                $stacked = $this->takeWord('stacked');
                $this->takeWord('current');
                $this->expectWord('diagnostics');
                $set = [];
                do {
                    $target = $this->parseTarget();
                    $this->takeOp(':=') || $this->expectOp('=');
                    $set[$target] = $this->parseName();
                } while ($this->takeOp(','));
                $this->expectOp(';');
                foreach ($set as $item) {
                    if (! in_array($item, ['row_count', 'message_text', 'returned_sqlstate', 'pg_exception_detail', 'pg_exception_hint'], true)) {
                        throw SqlError::unsupported('GET DIAGNOSTICS '.strtoupper($item));
                    }
                }

                return ['s' => 'diagnostics', 'set' => $set];
            case 'execute':
                $dynamic = $this->parseExecute();
                $this->expectOp(';');

                return ['s' => 'sql', 'q' => null, 'dynamic' => $dynamic, 'perform' => true];
            case 'open':
            case 'fetch':
            case 'close':
            case 'move':
                throw SqlError::unsupported('A cursor');
            case 'select':
            case 'insert':
            case 'update':
            case 'delete':
            case 'with':
                $node = $this->parseStatement();
                $this->expectOp(';');

                return ['s' => 'sql', 'q' => $node, 'perform' => false];
            case 'create':
            case 'alter':
            case 'drop':
            case 'grant':
            case 'revoke':
            case 'truncate':
            case 'comment':
            case 'notify':
                $node = $this->parseStatement();
                $this->expectOp(';');

                return ['s' => 'sql', 'q' => $node, 'perform' => true];
            case 'commit':
            case 'rollback':
                throw SqlError::unsupported('COMMIT inside a function');
        }
        // target := value;
        $target = $this->parseTarget();
        if ($this->isOp('[')) {
            throw SqlError::unsupported('Setting one item of a list');
        }
        $this->takeOp(':=') || $this->expectOp('=');
        $value = $this->parseExpr();
        $this->expectOp(';');

        return ['s' => 'set', 'to' => $target, 'e' => $value];
    }

    /** EXECUTE text [INTO [STRICT] targets] [USING values] */
    private function parseExecute(): array
    {
        $this->expectWord('execute');
        $dynamic = ['text' => $this->parseExpr(), 'using' => [], 'into' => null, 'strict' => false];
        while (true) {
            if ($this->takeWord('into')) {
                $dynamic['strict'] = $this->takeWord('strict');
                $dynamic['into'] = [];
                do {
                    $dynamic['into'][] = $this->parseTarget();
                } while ($this->takeOp(','));
            } elseif ($this->takeWord('using')) {
                do {
                    $dynamic['using'][] = $this->parseExpr();
                } while ($this->takeOp(','));
            } else {
                return $dynamic;
            }
        }
    }

    private function restOfStep(): string
    {
        $start = $this->at;
        $depth = 0;
        while ($this->peek()[0] !== 'end') {
            if ($this->isOp('(')) {
                $depth++;
            } elseif ($this->isOp(')')) {
                $depth--;
            } elseif ($depth === 0 && $this->isOp(';')) {
                break;
            }
            $this->at++;
        }
        $text = $this->textFrom($start);
        $this->expectOp(';');

        return $text;
    }

    private function parseLoopBody(): array
    {
        $list = $this->parseList(['end']);
        $this->expectWord('end', 'loop');
        if (in_array($this->peek()[0], ['id', 'qid'], true)) {
            $this->at++;
        }
        $this->expectOp(';');

        return $list;
    }

    private function parseIf(): array
    {
        $this->expectWord('if');
        $step = ['s' => 'if', 'when' => [], 'else' => []];
        $condition = $this->parseExpr();
        $this->expectWord('then');
        $step['when'][] = [$condition, $this->parseList(['elsif', 'elseif', 'else', 'end'])];
        while ($this->takeWord('elsif') || $this->takeWord('elseif')) {
            $condition = $this->parseExpr();
            $this->expectWord('then');
            $step['when'][] = [$condition, $this->parseList(['elsif', 'elseif', 'else', 'end'])];
        }
        if ($this->takeWord('else')) {
            $step['else'] = $this->parseList(['end']);
        }
        $this->expectWord('end', 'if');
        $this->expectOp(';');

        return $step;
    }

    private function parseCaseStep(): array
    {
        $this->expectWord('case');
        $operand = $this->isWord('when') ? null : $this->parseExpr();
        $step = ['s' => 'if', 'when' => [], 'else' => null];
        while ($this->takeWord('when')) {
            $tests = [];
            do {
                $value = $this->parseExpr();
                $tests[] = $operand === null ? $value : ['k' => 'bin', 'op' => '=', 'l' => $operand, 'r' => $value];
            } while ($this->takeOp(','));
            $condition = array_shift($tests);
            foreach ($tests as $test) {
                $condition = ['k' => 'bin', 'op' => 'or', 'l' => $condition, 'r' => $test];
            }
            $this->expectWord('then');
            $step['when'][] = [$condition, $this->parseList(['when', 'else', 'end'])];
        }
        if ($this->takeWord('else')) {
            $step['else'] = $this->parseList(['end']);
        }
        $this->expectWord('end', 'case');
        $this->expectOp(';');
        $step['else'] ??= [['s' => 'raise', 'level' => 'exception', 'format' => 'case not found', 'args' => [], 'using' => ['errcode' => ['k' => 'lit', 'type' => 'unknown', 'v' => '20000']]]];

        return $step;
    }

    private function parseFor(): array
    {
        $this->expectWord('for');
        $names = [];
        do {
            $names[] = $this->parseName();
        } while ($this->takeOp(','));
        $this->expectWord('in');
        if ($this->isWord('execute')) {
            $dynamic = $this->parseExecute();
            $this->expectWord('loop');

            return ['s' => 'forrow', 'label' => null, 'vars' => $names, 'q' => null, 'dynamic' => $dynamic, 'do' => $this->parseLoopBody()];
        }
        $reverse = $this->takeWord('reverse');
        if ($this->startsQuery() && ! $this->isOp('(')) {
            $query = $this->parseQuery();
            $this->expectWord('loop');

            return ['s' => 'forrow', 'label' => null, 'vars' => $names, 'q' => $query, 'do' => $this->parseLoopBody()];
        }
        if ($this->isOp('(') && $this->startsQuery(1)) {
            $mark = $this->at;
            $query = $this->parseQuery();
            if ($this->takeWord('loop')) {
                return ['s' => 'forrow', 'label' => null, 'vars' => $names, 'q' => $query, 'do' => $this->parseLoopBody()];
            }
            $this->at = $mark;
        }
        $from = $this->parseExpr();
        $this->expectOp('..');
        $to = $this->parseExpr();
        $by = $this->takeWord('by') ? $this->parseExpr() : null;
        $this->expectWord('loop');

        return ['s' => 'fornumber', 'label' => null, 'var' => $names[0], 'from' => $from, 'to' => $to, 'by' => $by, 'reverse' => $reverse, 'do' => $this->parseLoopBody()];
    }

    private function parseReturn(): array
    {
        $this->expectWord('return');
        if ($this->takeOp(';')) {
            return ['s' => 'return', 'e' => null];
        }
        if ($this->takeWord('next')) {
            $e = $this->isOp(';') ? null : $this->parseExpr();
            $this->expectOp(';');

            return ['s' => 'return_next', 'e' => $e];
        }
        if ($this->takeWord('query')) {
            if ($this->isWord('execute')) {
                $dynamic = $this->parseExecute();
                $this->expectOp(';');

                return ['s' => 'return_query', 'q' => null, 'dynamic' => $dynamic];
            }
            $query = $this->parseStatement();
            $this->expectOp(';');

            return ['s' => 'return_query', 'q' => $query];
        }
        $e = $this->parseExpr();
        $this->expectOp(';');

        return ['s' => 'return', 'e' => $e];
    }

    private function parseRaise(): array
    {
        $this->expectWord('raise');
        $step = ['s' => 'raise', 'level' => 'exception', 'format' => null, 'args' => [], 'using' => [], 'condition' => null];
        foreach (['debug', 'log', 'info', 'notice', 'warning', 'exception'] as $level) {
            if ($this->takeWord($level)) {
                $step['level'] = $level;
            }
        }
        if ($this->peek()[0] === 'str') {
            $step['format'] = $this->next()[1];
            while ($this->takeOp(',')) {
                $step['args'][] = $this->parseExpr();
            }
        } elseif ($this->takeWord('sqlstate')) {
            $step['condition'] = $this->next()[1];
        } elseif (! $this->isOp(';') && ! $this->isWord('using')) {
            $step['condition'] = $this->parseName();
        }
        if ($this->takeWord('using')) {
            do {
                $option = $this->parseName();
                $this->takeOp(':=') || $this->expectOp('=');
                $step['using'][$option] = $this->parseExpr();
            } while ($this->takeOp(','));
        }
        $this->expectOp(';');
        if ($step['format'] === null && $step['condition'] === null && $step['using'] === []) {
            $step['again'] = true;
        }

        return $step;
    }
}
