<?php

namespace Socket\Core\Realtime;

use Socket\Core\Support\Json;

/** The messages of the Realtime protocol: Phoenix 1.0 (objects), 2.0 (lists) and the binary broadcasts of 2.0. */
final class Frame
{
    /** @return ?array{join:?string,ref:?string,topic:string,event:string,payload:array<string,mixed>} */
    public static function read(string $data, bool $binary): ?array
    {
        if ($binary) {
            return self::readBinary($data);
        }
        $value = json_decode($data, true, 256);
        if (! is_array($value)) {
            return null;
        }
        [$join, $ref, $topic, $event, $payload] = array_is_list($value) && count($value) === 5 ? $value : [$value['join_ref'] ?? null, $value['ref'] ?? null, $value['topic'] ?? null, $value['event'] ?? null, $value['payload'] ?? []];
        if (! is_string($topic) || ! is_string($event) || strlen($topic) > 255 || strlen($event) > 255) {
            return null;
        }
        $text = fn ($part) => is_scalar($part) ? (string) $part : null;

        return ['join' => $text($join), 'ref' => $text($ref), 'topic' => $topic, 'event' => $event, 'payload' => is_array($payload) ? $payload : []];
    }

    private static function readBinary(string $data): ?array
    {
        if (strlen($data) < 7 || ord($data[0]) !== 3) {
            return null;
        }
        $sizes = array_map(ord(...), str_split(substr($data, 1, 5)));
        $text = ord($data[6]) === 1;
        $at = 7;
        $parts = [];
        foreach ($sizes as $size) {
            $parts[] = substr($data, $at, $size);
            $at += $size;
        }
        [$join, $ref, $topic, $event, $more] = $parts;
        $body = substr($data, $at);
        $payload = ['type' => 'broadcast', 'event' => $event] + ($text ? ['raw' => $body] : ['binary' => base64_encode($body)]) + (array) json_decode($more, true);
        if (($text && ! json_validate($body)) || $topic === '' || ! mb_check_encoding($topic.$event, 'UTF-8')) {
            return null;
        }

        return ['join' => $join === '' ? null : $join, 'ref' => $ref === '' ? null : $ref, 'topic' => $topic, 'event' => 'broadcast', 'payload' => $payload];
    }

    /** @param string $payload JSON text @return string the frame as text */
    public static function text(bool $lists, ?string $join, ?string $ref, string $topic, string $event, string $payload): string
    {
        return $lists
            ? '['.Json::encode($join).','.Json::encode($ref).','.Json::encode($topic).','.Json::encode($event).','.$payload.']'
            : '{"topic":'.Json::encode($topic).',"event":'.Json::encode($event).',"payload":'.$payload.',"ref":'.Json::encode($ref).',"join_ref":'.Json::encode($join).'}';
    }

    /** A broadcast of bytes, as only protocol 2.0 can carry it */
    public static function bytes(string $topic, string $event, string $bytes, string $meta): string
    {
        return chr(4).chr(strlen($topic)).chr(min(255, strlen($event))).chr(strlen($meta)).chr(0).$topic.substr($event, 0, 255).$meta.$bytes;
    }
}
