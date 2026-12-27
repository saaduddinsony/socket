<?php

namespace App\Socket;

/**
 * Asks the web server for files that it must not show, the way a visitor would. A server that does
 * not read .htaccess shows them until its owner closes the folders.
 */
final class Exposure
{
    private const WORD = 'socket-probe';

    private const FOLDER = 'data-probe';

    /** @return list<string> addresses below Socket's own that must stay closed */
    public static function probes(Install $install): array
    {
        $probes = [];
        if ($install->dataIsBelowWeb()) {
            // Not the data folder itself: its name is not for visitors, who can read the set-up page
            $folder = $install->web.'/'.self::FOLDER;
            @mkdir($folder, 0755);
            foreach (['.htaccess' => "Require all denied\n", 'probe.txt' => self::WORD, 'probe.php' => "<?php echo '".self::WORD."';\n"] as $name => $text) {
                @file_put_contents("{$folder}/{$name}", $text);
            }
            array_push($probes, self::FOLDER.'/probe.txt', self::FOLDER.'/probe.php');
        }
        if (str_starts_with($install->root, $install->web.'/')) {
            // The program is all PHP. A server that runs it shows nothing of it, and one that does not would show its text.
            $system = substr($install->root, strlen($install->web) + 1);
            $probes[] = "{$system}/probe.php";
        }

        return $probes;
    }

    /** Takes away what the questions needed */
    public static function clean(Install $install): void
    {
        foreach (['.htaccess', 'probe.txt', 'probe.php'] as $name) {
            @unlink($install->web.'/'.self::FOLDER."/{$name}");
        }
        @rmdir($install->web.'/'.self::FOLDER);
    }

    /** @return ?string what to do, when one of them opens. A host that lets no program ask leaves it to the browser. */
    public static function found(Install $install): ?string
    {
        if (! function_exists('curl_multi_init') || ! function_exists('curl_multi_exec')) {
            return null;
        }
        $all = curl_multi_init();
        $asked = [];
        foreach (self::probes($install) as $path) {
            $one = curl_init(Address::seen().'/'.$path);
            // The answer is only looked at for a word that is no secret, so a certificate that is not there yet does not matter
            curl_setopt_array($one, [CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 5, CURLOPT_CONNECTTIMEOUT => 3, CURLOPT_SSL_VERIFYPEER => false, CURLOPT_SSL_VERIFYHOST => 0, CURLOPT_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS, CURLOPT_RANGE => '0-4095']);
            curl_multi_add_handle($all, $one);
            $asked[] = $one;
        }
        do {
            $state = curl_multi_exec($all, $running);
            if ($running) {
                curl_multi_select($all, 0.2);
            }
        } while ($running && $state === CURLM_OK);
        foreach ($asked as $one) {
            $code = (int) curl_getinfo($one, CURLINFO_RESPONSE_CODE);
            if ($code >= 200 && $code < 300 && preg_match('#'.self::WORD.'#', (string) curl_multi_getcontent($one))) {
                return self::advice($install);
            }
        }

        return null;
    }

    public static function advice(Install $install): string
    {
        $base = Address::base();
        $folders = ['system' => "{$base}/system/"] + ($install->dataIsBelowWeb() ? ['data' => "{$base}/".rtrim(Install::shown($install->data), '…')] : []);

        return 'Anybody could open files in the folder '.($install->dataIsBelowWeb() ? '"data-…"' : '"system"').', because this web server does not read .htaccess files. Ask your host for Apache or LiteSpeed for this website. On a server of your own with nginx, add this to the website\'s "server" part, reload nginx and try again: '
            .implode(' ', array_map(fn ($folder) => "location ^~ {$folder} { return 404; }", $folders));
    }
}
