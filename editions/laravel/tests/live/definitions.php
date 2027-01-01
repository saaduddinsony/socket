<?php

// Reads a list of [sql, kept columns, names in the database, whether it belongs to a kept column] and answers with what the model would get of each

require __DIR__.'/../../vendor/autoload.php';

echo json_encode(array_map(
    fn ($one) => Socket\Core\Dashboard\Copilot\Safe::definition($one[0], $one[1], array_fill_keys($one[2], true), $one[3]),
    json_decode(stream_get_contents(STDIN), true)
), JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
