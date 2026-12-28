<?php

namespace Socket\Core\Ai\Knowledge;

use XMLReader;

/** Makes text of documents of Word, Excel and PowerPoint, with their headings, lists and tables */
final class Office
{
    /** @return list<string> the document, its sheets or its slides */
    public static function read(string $data, string $kind): array
    {
        if (str_starts_with($data, "\xD0\xCF\x11\xE0")) {
            throw new Unreadable('This file is locked with a password, or in the format of before 2007. Save it as .'.$kind.' without a password, and upload it again.');
        }
        $pack = Pack::open($data);

        return match ($kind) {
            'docx' => [self::word($pack)],
            'xlsx' => self::excel($pack),
            'pptx' => self::slides($pack),
        };
    }

    // ------------------------------------------------------------------ Word

    private static function word(Pack $pack): string
    {
        $main = 'word/document.xml';
        if (! $pack->has($main)) {
            foreach ($pack->relations('.') + $pack->relations('') as $to) {
                str_contains($to, 'document') && $pack->has($to) && $main = $to;
            }
        }
        // The names that Word gives, for a document that does not say what its styles are
        $levels = ['Title' => 1, 'Heading1' => 1, 'Heading2' => 2, 'Heading3' => 3, 'Heading4' => 4, 'Heading5' => 5, 'Heading6' => 6];
        if ($pack->has('word/styles.xml')) {
            $levels = [];
            $xml = $pack->xml('word/styles.xml');
            $id = '';
            while (@$xml->read()) {
                if ($xml->nodeType === XMLReader::ELEMENT) {
                    $value = (string) $xml->getAttribute('w:val');
                    match ($xml->localName) {
                        'style' => $id = (string) $xml->getAttribute('w:styleId'),
                        'name' => preg_match('/^(?:heading (\d)|(title))$/i', $value, $m) && $levels[$id] = isset($m[2]) ? 1 : (int) $m[1],
                        'numId' => $value !== '0' && $levels[$id] ??= -1,
                        'outlineLvl' => $value < 6 && (($levels[$id] ?? -1) < 0) && $levels[$id] = (int) $value + 1,
                        default => null,
                    };
                }
            }
        }
        $text = self::paragraphs($pack->xml($main), $levels);
        foreach (['word/footnotes.xml', 'word/endnotes.xml'] as $notes) {
            if ($pack->has($notes)) {
                $more = trim(self::paragraphs($pack->xml($notes), []));
                $more === '' || $text .= "\n\n".$more;
            }
        }

        return trim($text);
    }

    /** @param array<string,int> $levels the styles that are headings, and -1 for those of lists */
    private static function paragraphs(XMLReader $xml, array $levels): string
    {
        $out = $line = '';
        $level = 0;
        $item = null;
        $tables = [];
        $skip = 0;
        $was = '';
        while (@$xml->read()) {
            $name = $xml->localName;
            $closes = $xml->nodeType === XMLReader::END_ELEMENT;
            // What was moved away, and what is there a second time for old programs
            if (in_array($name, ['moveFrom', 'Fallback', 'del', 'instrText'], true)) {
                $xml->nodeType === XMLReader::ELEMENT && ! $xml->isEmptyElement ? $skip++ : ($closes && $skip--);

                continue;
            }
            if ($skip > 0) {
                continue;
            }
            if ($xml->nodeType === XMLReader::ELEMENT) {
                switch ($name) {
                    case 'p':
                        $line = '';
                        [$level, $item] = [0, null];
                        break;
                    case 'pStyle':
                        $level = $levels[(string) $xml->getAttribute('w:val')] ?? 0;
                        if ($level < 0) {
                            [$level, $item] = [0, 0];
                        }
                        break;
                    case 'ilvl': $item = (int) $xml->getAttribute('w:val');
                        break;
                    case 'numId':
                        $item = $xml->getAttribute('w:val') === '0' ? null : $item ?? 0;
                        break;
                    case 't': $line .= $xml->readString();
                        break;
                    case 'tab': $line .= $line === '' ? '' : "\t";
                        break;
                    case 'br':
                    case 'cr': $line .= "\n";
                        break;
                    case 'noBreakHyphen': $line .= '-';
                        break;
                    case 'tbl': $tables[] = ['rows' => [], 'row' => [], 'cell' => ''];
                        break;
                    case 'tr': $tables !== [] && $tables[count($tables) - 1]['row'] = [];
                        break;
                    case 'tc': $tables !== [] && $tables[count($tables) - 1]['cell'] = '';
                        break;
                }
                if ($name !== 'p' || ! $xml->isEmptyElement) {
                    continue;
                }
                $closes = true;
            }
            if (! $closes) {
                continue;
            }
            $top = count($tables) - 1;
            if ($name === 'p' && trim($line) !== '') {
                $line = trim($line);
                if ($top >= 0) {
                    $tables[$top]['cell'] .= ($tables[$top]['cell'] === '' ? '' : ' ').$line;
                } else {
                    $mark = $level > 0 ? str_repeat('#', min(6, $level)).' ' : ($item !== null ? str_repeat('  ', min(8, $item)).'- ' : '');
                    $kind = $mark !== '' && $level === 0 ? 'item' : 'text';
                    $out .= ($kind === 'item' && $was === 'item' ? "\n" : "\n\n").$mark.($mark === '' ? $line : str_replace("\n", ' ', $line));
                    $was = $kind;
                }
                $line = '';
            } elseif ($name === 'tc' && $top >= 0) {
                $tables[$top]['row'][] = $tables[$top]['cell'];
            } elseif ($name === 'tr' && $top >= 0) {
                $tables[$top]['rows'][] = $tables[$top]['row'];
            } elseif ($name === 'tbl' && $top >= 0) {
                $table = array_pop($tables);
                if ($top > 0) {
                    // A table in a cell of a table is a line of words
                    $tables[$top - 1]['cell'] .= ' '.implode('; ', array_map(fn ($row) => implode(' ', $row), $table['rows']));
                } else {
                    $out .= "\n\n".self::table($table['rows']);
                    $was = 'table';
                }
            }
        }

        return $out;
    }

    /** A small file can say a long text, or an empty cell, a million times */
    private static function fits(int $cells, int $letters): void
    {
        if ($cells > 2_000_000 || $letters > 24_000_000) {
            throw new Unreadable('This file holds a table that is too large to read as a document. A table of the database is a better place for it.');
        }
    }

    /** @param list<list<string>> $rows */
    public static function table(array $rows): string
    {
        $rows = array_values(array_filter($rows, fn ($row) => trim(implode('', $row)) !== ''));
        if ($rows === []) {
            return '';
        }
        $wide = max(array_map(count(...), $rows));
        self::fits(count($rows) * $wide, 0);
        $line = fn (array $row) => '| '.implode(' | ', array_map(fn ($cell) => str_replace(['|', "\n"], ['\|', ' '], trim((string) $cell)), array_pad($row, $wide, ''))).' |';

        return $line(array_shift($rows))."\n|".str_repeat(' --- |', $wide).($rows === [] ? '' : "\n".implode("\n", array_map($line, $rows)));
    }

    // ------------------------------------------------------------------ Excel

    /** @return list<string> */
    private static function excel(Pack $pack): array
    {
        $texts = $dates = [];
        if ($pack->has('xl/sharedStrings.xml')) {
            $xml = $pack->xml('xl/sharedStrings.xml');
            $one = '';
            $deaf = false;
            while (@$xml->read()) {
                if ($xml->nodeType === XMLReader::ELEMENT) {
                    match ($xml->localName) {
                        'si' => $one = '',
                        // How a word of Japanese is spoken is not part of the text
                        'rPh' => $deaf = true,
                        't' => $deaf || $one .= $xml->readString(),
                        default => null,
                    };
                    $xml->localName === 'si' && $xml->isEmptyElement && $texts[] = '';
                } elseif ($xml->nodeType === XMLReader::END_ELEMENT) {
                    $xml->localName === 'si' && $texts[] = $one;
                    $xml->localName === 'rPh' && $deaf = false;
                }
            }
        }
        if ($pack->has('xl/styles.xml')) {
            $xml = $pack->xml('xl/styles.xml');
            $own = [];
            $in = false;
            while (@$xml->read()) {
                if ($xml->localName === 'cellXfs') {
                    $in = $xml->nodeType === XMLReader::ELEMENT;
                } elseif ($xml->nodeType === XMLReader::ELEMENT && $xml->localName === 'numFmt') {
                    $own[(int) $xml->getAttribute('numFmtId')] = preg_replace('/\[[^\]]*\]|"[^"]*"|\\\\./', '', (string) $xml->getAttribute('formatCode'));
                } elseif ($in && $xml->nodeType === XMLReader::ELEMENT && $xml->localName === 'xf') {
                    $id = (int) $xml->getAttribute('numFmtId');
                    $day = ($id >= 14 && $id <= 17) || $id === 22 || preg_match('/[yd]/i', $own[$id] ?? '');
                    $hour = in_array($id, [18, 19, 20, 21, 22, 45, 46, 47], true) || preg_match('/[hs]/i', $own[$id] ?? '');
                    $dates[] = $day ? ($hour ? 'Y-m-d H:i' : 'Y-m-d') : ($hour ? 'H:i:s' : null);
                }
            }
        }
        $sheets = [];
        $since = 25_569;
        $xml = $pack->xml('xl/workbook.xml');
        while (@$xml->read()) {
            if ($xml->nodeType === XMLReader::ELEMENT && $xml->localName === 'sheet') {
                $sheets[] = [(string) $xml->getAttribute('name'), (string) $xml->getAttribute('r:id')];
            } elseif ($xml->nodeType === XMLReader::ELEMENT && $xml->localName === 'workbookPr' && in_array($xml->getAttribute('date1904'), ['1', 'true'], true)) {
                $since = 24_107;
            }
        }
        $to = $pack->relations('xl/workbook.xml');
        $pages = [];
        foreach ($sheets as [$name, $id]) {
            if (isset($to[$id]) && $pack->has($to[$id]) && str_contains($to[$id], 'worksheets')) {
                $table = self::table(self::sheet($pack->xml($to[$id]), $texts, $dates, $since));
                $pages[] = "## {$name}".($table === '' ? '' : "\n\n{$table}");
            }
        }

        return $pages;
    }

    private static function sheet(XMLReader $xml, array $texts, array $dates, int $since): array
    {
        $rows = $row = [];
        $column = $cells = $letters = 0;
        $kind = $value = '';
        $style = 0;
        while (@$xml->read()) {
            if ($xml->nodeType === XMLReader::ELEMENT) {
                switch ($xml->localName) {
                    case 'row':
                        $row = [];
                        $column = 0;
                        break;
                    case 'c':
                        if (preg_match('/^([A-Z]{1,3})\d/', (string) $xml->getAttribute('r'), $m)) {
                            $column = 0;
                            foreach (str_split($m[1]) as $letter) {
                                $column = $column * 26 + ord($letter) - 64;
                            }
                        } else {
                            $column++;
                        }
                        [$kind, $style, $value] = [(string) $xml->getAttribute('t'), (int) $xml->getAttribute('s'), ''];
                        break;
                    case 'v':
                    case 't':
                        $value .= $xml->readString();
                        break;
                }
            } elseif ($xml->nodeType === XMLReader::END_ELEMENT) {
                if ($xml->localName === 'c' && $value !== '') {
                    $row[$column - 1] = match (true) {
                        $kind === 's' => $texts[(int) $value] ?? '',
                        $kind === 'b' => $value === '1' ? 'TRUE' : 'FALSE',
                        ($kind === '' || $kind === 'n') && is_numeric($value) => ($dates[$style] ?? null) !== null && (float) $value >= 0 && (float) $value < 3_000_000
                            ? gmdate($dates[$style], (int) round(((float) $value - $since) * 86_400)) : (string) (strpbrk($value, '.eE') === false ? $value : round((float) $value, 10)),
                        default => $value,
                    };
                    self::fits(0, $letters += strlen($row[$column - 1]));
                } elseif ($xml->localName === 'row' && $row !== []) {
                    $last = max(array_keys($row));
                    // Somebody who coloured a cell far to the right has not made the table that wide
                    self::fits($cells += $last > 1_000 ? count($row) : $last + 1, 0);
                    $rows[] = $last > 1_000 ? array_values($row) : array_replace(array_fill(0, $last + 1, ''), $row);
                    if (count($rows) > 200_000) {
                        throw new Unreadable('This sheet has more than 200,000 rows. A table of the database is a better place for it.');
                    }
                }
            }
        }
        // Columns that are empty from top to bottom
        $used = [];
        foreach ($rows as $row) {
            foreach ($row as $at => $cell) {
                $cell === '' || $used[$at] = true;
            }
        }
        ksort($used);
        self::fits(count($rows) * count($used), 0);

        return array_map(fn ($row) => array_map(fn ($at) => $row[$at] ?? '', array_keys($used)), $rows);
    }

    // ------------------------------------------------------------------ PowerPoint

    /** @return list<string> */
    private static function slides(Pack $pack): array
    {
        $to = $pack->relations('ppt/presentation.xml');
        $slides = [];
        $xml = $pack->xml('ppt/presentation.xml');
        while (@$xml->read()) {
            if ($xml->nodeType === XMLReader::ELEMENT && $xml->localName === 'sldId') {
                $slides[] = $to[(string) $xml->getAttribute('r:id')] ?? '';
            }
        }
        $pages = [];
        foreach ($slides as $slide) {
            if (! $pack->has($slide)) {
                continue;
            }
            $text = self::slide($pack->xml($slide));
            foreach ($pack->relations($slide) as $other) {
                if (str_contains($other, 'notesSlide') && $pack->has($other)) {
                    $notes = trim(self::slide($pack->xml($other)));
                    $notes === '' || $text .= "\n\nNotes: {$notes}";
                }
            }
            $pages[] = trim($text);
        }

        return $pages;
    }

    private static function slide(XMLReader $xml): string
    {
        $out = $line = $role = $cell = '';
        $rows = $row = [];
        $in = false;
        $level = 0;
        while (@$xml->read()) {
            $name = $xml->localName;
            if ($xml->nodeType === XMLReader::ELEMENT) {
                switch ($name) {
                    case 'sp': $role = '';
                        break;
                    case 'ph': $role = (string) $xml->getAttribute('type') ?: 'body';
                        break;
                    case 'p':
                        $line = '';
                        $level = 0;
                        break;
                    case 'pPr': $level = (int) $xml->getAttribute('lvl');
                        break;
                    case 't': $line .= $xml->readString();
                        break;
                    case 'br': $line .= ' ';
                        break;
                    case 'tbl': [$in, $rows] = [true, []];
                        break;
                    case 'tr': $row = [];
                        break;
                    case 'tc': $cell = '';
                        break;
                }
            } elseif ($xml->nodeType === XMLReader::END_ELEMENT) {
                // The number and the date at the foot of a slide say nothing
                if ($name === 'p' && trim($line) !== '' && ! in_array($role, ['sldNum', 'dt', 'ftr', 'hdr'], true)) {
                    if ($in) {
                        $cell .= ($cell === '' ? '' : ' ').trim($line);
                    } else {
                        $out .= match (true) {
                            in_array($role, ['title', 'ctrTitle'], true) => "\n\n# ".trim($line),
                            $level > 0 => "\n".str_repeat('  ', $level).'- '.trim($line),
                            default => "\n".trim($line),
                        };
                    }
                    $line = '';
                } elseif ($name === 'sp') {
                    $out .= "\n";
                    $role = '';
                } elseif ($name === 'tc') {
                    $row[] = $cell;
                } elseif ($name === 'tr') {
                    $rows[] = $row;
                } elseif ($name === 'tbl') {
                    $out .= "\n\n".self::table($rows)."\n";
                    $in = false;
                }
            }
        }

        return trim((string) preg_replace('/\n{3,}/', "\n\n", $out));
    }
}
