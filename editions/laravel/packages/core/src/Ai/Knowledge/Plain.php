<?php

namespace Socket\Core\Ai\Knowledge;

/** Plain text, in whatever letters it was written down */
final class Plain
{
    public static function of(string $data, string $type = ''): string
    {
        foreach (["\xEF\xBB\xBF" => 'UTF-8', "\xFF\xFE\0\0" => 'UTF-32LE', "\0\0\xFE\xFF" => 'UTF-32BE', "\xFF\xFE" => 'UTF-16LE', "\xFE\xFF" => 'UTF-16BE'] as $mark => $letters) {
            if (str_starts_with($data, $mark)) {
                return self::clean(mb_convert_encoding(substr($data, strlen($mark)), 'UTF-8', $letters));
            }
        }
        if (! mb_check_encoding($data, 'UTF-8')) {
            $said = preg_match('/charset\s*=\s*["\']?([\w-]+)/i', $type, $m) || preg_match('/<meta[^>]+charset\s*=\s*["\']?([\w-]+)/i', substr($data, 0, 4096), $m) ? strtolower($m[1]) : '';
            $known = array_change_key_case(array_combine(mb_list_encodings(), mb_list_encodings()));
            $from = $known[$said] ?? ['gb2312' => 'GB18030', 'gbk' => 'GB18030', 'shift_jis' => 'SJIS-win', 'latin1' => 'Windows-1252', 'iso-8859-1' => 'Windows-1252'][$said] ?? 'Windows-1252';
            $data = mb_convert_encoding($data, 'UTF-8', $from === 'UTF-8' ? 'Windows-1252' : $from);
        } elseif (substr_count(substr($data, 0, 2000), "\0") > 20) {
            $data = mb_convert_encoding($data, 'UTF-8', $data[0] === "\0" ? 'UTF-16BE' : 'UTF-16LE');
        }

        return self::clean($data);
    }

    /** Without what no database keeps, and with one kind of line end */
    public static function clean(string $text): string
    {
        $text = str_replace(["\r\n", "\r"], "\n", mb_scrub($text, 'UTF-8'));

        return (string) preg_replace('/[\x00-\x08\x0B\x0E-\x1F\x7F]/', '', str_replace("\f", "\n\n", $text));
    }
}
