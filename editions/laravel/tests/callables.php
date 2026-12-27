<?php

/*
 * Finds places where early versions of PHP 8.3 free what they should not.
 *
 * When something throws while a call still waits for its arguments, PHP counts the arguments that
 * are there already. Those versions miscount after a "name(...)" and may free an argument that never
 * was: the process crashes, or goes on with broken memory. It takes a "name(...)" in a call that is
 * itself an argument, with more arguments before it than the call around it has. The way out is a
 * variable, or a plain "fn".
 *
 * php tests/callables.php <folder>...
 */
$found = [];
foreach (array_slice($argv, 1) as $folder) {
    foreach (new RecursiveIteratorIterator(new RecursiveDirectoryIterator($folder, FilesystemIterator::SKIP_DOTS)) as $file) {
        if ($file->getExtension() !== 'php') {
            continue;
        }
        $tokens = array_values(array_filter(PhpToken::tokenize((string) file_get_contents($file->getPathname())), fn ($token) => ! $token->isIgnorable()));
        $open = [];
        foreach ($tokens as $at => $token) {
            $before = $tokens[$at - 1] ?? null;
            if ($token->text === '(') {
                $called = $before !== null && ($before->is([T_STRING, T_NAME_QUALIFIED, T_NAME_FULLY_QUALIFIED, T_VARIABLE, T_STATIC]) || in_array($before->text, [')', ']', '}'], true)) && ! ($tokens[$at - 2] ?? $before)->is(T_FUNCTION);
                if ($called && ($tokens[$at + 1]->text ?? '') === '...' && ($tokens[$at + 2]->text ?? '') === ')') {
                    // Only the calls since the last function body or statement wait for this one
                    $places = [];
                    foreach (array_reverse($open) as [$kind, $place]) {
                        if ($kind === '{') {
                            break;
                        }
                        $kind === 'call' && $places[] = $place;
                    }
                    for ($n = 0; $n + 1 < count($places); $n++) {
                        if ($places[$n] > $places[$n + 1]) {
                            $found[] = "{$file->getPathname()}:{$token->line}";
                            break;
                        }
                    }
                }
                $open[] = [$called ? 'call' : '(', 0];
            } elseif (in_array($token->text, ['[', '{', '${', '#['], true) || $token->is(T_CURLY_OPEN)) {
                $open[] = [$token->text === '{' ? '{' : '[', 0];
            } elseif (in_array($token->text, [')', ']', '}'], true)) {
                array_pop($open);
            } elseif ($token->text === ',' && $open !== []) {
                $open[array_key_last($open)][1]++;
            }
        }
    }
}
echo implode("\n", array_unique($found)), $found === [] ? '' : "\n";
exit($found === [] ? 0 : 1);
