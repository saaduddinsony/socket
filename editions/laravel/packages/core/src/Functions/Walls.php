<?php

namespace Socket\Core\Functions;

use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Outside;

/**
 * Keeps TypeScript functions on the internet. A hosting server's inner network belongs to its other customers too,
 * so Deno may connect to no address inside, by whatever name it is called. Whoever runs the server can open places.
 */
final class Walls
{
    private const INSIDE = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4'];

    /** ::ffff:10.0.0.1 is read as 10.0.0.1, so the ranges above close it */
    private const INSIDE_SIX = ['fc00::/7', 'fe80::/10', 'fec0::/10', '64:ff9b:1::/48', '100::/64', '2001:db8::/32', 'ff00::/8'];

    /** How a Deno may want a range to be written. 2.9 takes none of these. */
    private const SPELLINGS = ['[%s]/%s', '[%s/%s]', '%s/%s'];

    /** Where rented servers hand out their own keys. No owner's switch opens these. */
    private const NEVER = ['169.254.169.254', '169.254.170.2', '[fd00:ec2::254]'];

    /** @return array{0:string,1:bool} what Deno may not reach, and whether calls to the project itself go through Socket */
    public static function around(Project $project, string $deno): array
    {
        $open = Outside::places();
        if (in_array('1', $open, true)) {
            return [implode(',', self::NEVER), false];
        }
        $six = self::sure($project, $deno);
        if ($six === '' && ! in_array('ipv6', $open, true) && self::speaksSix()) {
            throw new Fail(503, 'TYPESCRIPT_UNAVAILABLE', 'The inner network of this server speaks IPv6, and the Deno here cannot be kept out of a range of IPv6 addresses. Whoever runs this server can allow it all the same: php artisan socket:allow ipv6');
        }
        $closed = self::INSIDE;
        foreach ($open as $place) {
            // A place with a port is for requests of Socket's own. Deno would get the whole machine.
            if (preg_match('/^[a-z0-9._-]+$/D', $place)) {
                foreach (filter_var($place, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) ? [$place] : (gethostbynamel($place) ?: []) as $address) {
                    in_array($address, self::NEVER, true) || $closed = self::without($closed, ip2long($address));
                }
            }
        }
        $six = ['[::]', '[::1]', ...($six === '' ? [] : array_map(fn ($range) => self::spelled($six, $range), self::insideSix()))];
        foreach (function_exists('net_get_interfaces') ? (net_get_interfaces() ?: []) : [] as $interface) {
            foreach ($interface['unicast'] ?? [] as $one) {
                $address = explode('%', $one['address'] ?? '')[0];
                if (filter_var($address, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6) && ! Outside::open($address) && ! in_array("[{$address}]", $open, true)) {
                    $six[] = "[{$address}]";
                }
            }
        }

        return [implode(',', array_unique([...$closed, ...self::NEVER, ...$six])), Outside::wrong($project->url(), '') !== null];
    }

    /** @return list<string> with every inner address of IPv4 as a gateway from IPv6 calls it. The rest behind such a gateway is the internet. */
    private static function insideSix(): array
    {
        return [...self::INSIDE_SIX, ...array_map(function (string $range) {
            [$start, $bits] = explode('/', $range);

            return vsprintf('64:ff9b::%x:%x', array_values(unpack('n2', inet_pton($start)))).'/'.(96 + (int) $bits);
        }, self::INSIDE)];
    }

    private static function spelled(string $how, string $range): string
    {
        return vsprintf($how, explode('/', $range));
    }

    /** Whether this machine has an address of its own in an inner network of IPv6. Where nobody can tell, it has. */
    private static function speaksSix(): bool
    {
        if (function_exists('net_get_interfaces') && is_array($all = @net_get_interfaces())) {
            $own = array_column(array_merge(...array_values(array_map(fn ($one) => $one['unicast'] ?? [], $all))), 'address');
        } elseif (is_array($lines = @file('/proc/net/if_inet6'))) {
            $own = array_map(fn ($line) => implode(':', str_split(substr($line, 0, 32), 4)), $lines);
        } else {
            return ! @is_file('/proc/net/dev') || @file_exists('/proc/net/if_inet6');
        }

        return array_filter($own, fn ($one) => strlen($raw = (string) @inet_pton(explode('%', (string) $one)[0])) === 16 && (ord($raw[0]) & 0xFE) === 0xFC) !== [];
    }

    /** @param list<string> $ranges @return list<string> the same ranges, cut up around one address */
    private static function without(array $ranges, int $address): array
    {
        $left = [];
        foreach ($ranges as $range) {
            [$start, $bits] = explode('/', $range);
            [$start, $bits] = [ip2long($start), (int) $bits];
            if ($address < $start || $address >= $start + (1 << (32 - $bits))) {
                $left[] = $range;

                continue;
            }
            // Each step keeps the half that the address is not in
            while ($bits < 32) {
                $half = 1 << (32 - ++$bits);
                if ($address >= $start + $half) {
                    $left[] = long2ip($start)."/{$bits}";
                    $start += $half;
                } else {
                    $left[] = long2ip($start + $half)."/{$bits}";
                }
            }
        }

        return $left;
    }

    /**
     * Asks this Deno once whether it looks at the address behind a name, which old ones do not, and whether it can be
     * kept out of a range of IPv6 addresses. @return string how it wants such a range written, or '' where it takes none
     */
    private static function sure(Project $project, string $deno): string
    {
        $note = $project->path('cache/deno-holds');
        $about = '2 '.$deno.' '.@filemtime($deno).' '.@filesize($deno);
        $known = explode("\n", (string) @file_get_contents($note));
        if ($known[0] !== $about) {
            $file = $project->path('cache/deno-holds.js');
            @mkdir(dirname($file), 0700, true);
            file_put_contents($file, "const held = async (work) => { try { await work() } catch (error) { return /net access/.test(`\${error.message} \${error.cause?.message ?? ''}`) } return false }\n"
                ."const to = (hostname) => held(() => Deno.connect({ hostname, port: 4180 }))\n"
                ."const all = Deno.args[0] === 'range' ? [await to('fd12:3456::1')] : [await held(() => fetch('http://localhost:4180/')), await to('localhost'), await to('::1'), await to('::ffff:127.0.0.1')]\n"
                ."console.log(all.every(Boolean) ? 'held' : 'open')\n");
            $ask = function (string $closed, string ...$more) use ($project, $deno, $file): string {
                $process = proc_open([$deno, 'run', '--quiet', '--no-prompt', '--no-lock', '--no-config', '--allow-net', "--deny-net={$closed}", $file, ...$more], [['file', '/dev/null', 'r'], ['pipe', 'w'], ['file', '/dev/null', 'w']], $pipes, null, ['DENO_DIR' => $project->path('cache/deno-files'), 'DENO_NO_UPDATE_CHECK' => '1', 'NO_COLOR' => '1']);
                $said = is_resource($process) ? trim((string) stream_get_contents($pipes[1])) : '';
                is_resource($process) && proc_close($process);

                return $said;
            };
            $known = [$about, $ask('127.0.0.0/8,[::1]'), ''];
            foreach ($known[1] === 'held' ? self::SPELLINGS : [] as $how) {
                if ($ask(self::spelled($how, 'fc00::/7'), 'range') === 'held') {
                    $known[2] = $how;
                    break;
                }
            }
            @file_put_contents($note, implode("\n", $known));
        }
        if (($known[1] ?? '') !== 'held') {
            throw new Fail(503, 'TYPESCRIPT_UNAVAILABLE', 'The Deno on this server is too old to keep functions out of the server\'s inner network. Put a newer one in its place: 2.9 or later.');
        }

        return $known[2] ?? '';
    }
}
