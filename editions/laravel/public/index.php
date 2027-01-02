<?php

// The front door of Socket. This file is written so that an old PHP can still read it and say so.
if (PHP_VERSION_ID < 80300) {
    header('HTTP/1.1 503 Service Unavailable');
    header('Content-Type: text/html; charset=utf-8');
    echo '<!doctype html><meta name="viewport" content="width=device-width"><title>Socket</title><body style="font:16px/1.6 system-ui;max-width:36rem;margin:4rem auto;padding:0 1rem">'
        .'<h1 style="font-size:1.4rem">Socket needs PHP 8.3 or newer</h1><p>This website runs PHP '.PHP_VERSION.'. In your hosting control panel, open <b>Select PHP Version</b> or <b>MultiPHP Manager</b>, choose 8.3 or newer for this website, and load this page again.</p>';
    exit;
}

define('LARAVEL_START', microtime(true));

// In the package the program lies beside this file. In the repository it is one folder up.
$root = is_dir(__DIR__.'/system') || is_file(__DIR__.'/data-update.php') ? __DIR__.'/system' : dirname(__DIR__);

/*
 * The update button puts a new program in the place of the old one, see App\Socket\Updater. What has to go on when that
 * is broken off stands here, because this file is there whatever happens to the program. Every request holds a shared
 * lock on this file, so that the program is never changed under it. data-update.php says how far a change is:
 *   wait   the change waits until the requests under way have ended. New ones wait in turn.
 *   swap   the folders are being renamed: system to <folder>/old, then <folder>/new to system
 *   trial  the new program has not answered yet. One request tries it, and the others wait.
 *   back   it did not work: system goes to <folder>/failed, and <folder>/old to system
 */
function socket_note($phase, array $change)
{
    $file = __DIR__.'/data-update.php';
    $text = "<?php exit; ?>\n".json_encode(array('phase' => $phase, 'at' => time()) + $change);
    $temporary = __DIR__.'/data-update.'.bin2hex(random_bytes(6)).'.php';
    if (@file_put_contents($temporary, $text) !== strlen($text) || ! @rename($temporary, $file)) {
        @unlink($temporary);

        return false;
    }

    return true;
}

function socket_change()
{
    clearstatcache();
    $text = (string) @file_get_contents(__DIR__.'/data-update.php');
    $change = json_decode((string) substr($text, (int) strpos($text, "\n") + 1), true);
    // Only a folder of this name, beside this file, is ever touched
    if (! is_array($change) || ! isset($change['phase'], $change['folder']) || ! preg_match('/^data-update-[0-9a-f]{20}x$/D', $change['folder'])) {
        return null;
    }

    return $change;
}

/** Puts the folders in order, from wherever it was broken off. Only for who holds the lock alone. */
function socket_settle(array $change)
{
    $here = __DIR__.'/system';
    $there = __DIR__.'/'.$change['folder'];
    clearstatcache();
    if ($change['phase'] === 'swap') {
        if (is_dir($there.'/new')) {
            if (is_dir($here) && ! @rename($here, $there.'/old')) {
                return socket_ended($change, 'This host did not let Socket rename its program folder.');
            }
            if (! @rename($there.'/new', $here)) {
                @rename($there.'/old', $here);

                return socket_ended($change, 'This host did not let Socket put the new program in its place.');
            }
        }

        return socket_note('trial', $change);
    }
    if ($change['phase'] === 'back' && is_dir($there.'/old')) {
        if (is_dir($here) && ! @rename($here, $there.'/failed')) {
            return false;
        }
        if (! @rename($there.'/old', $here)) {
            return false;
        }
    }

    return socket_ended($change, isset($change['why']) ? $change['why'] : 'The new version did not start.');
}

/** What came of it, for the program that runs from here on */
function socket_ended(array $change, $why)
{
    @file_put_contents(__DIR__.'/'.$change['folder'].'/result.php', "<?php exit; ?>\n".json_encode(array('ok' => $why === null, 'why' => $why), JSON_INVALID_UTF8_SUBSTITUTE));
    function_exists('opcache_reset') && @opcache_reset();

    return @unlink(__DIR__.'/data-update.php');
}

/** The new program did not work: the old one comes back */
function socket_back(array $change, $why)
{
    $change['why'] = substr((string) $why, 0, 600);
    if (socket_note('back', $change)) {
        $change['phase'] = 'back';
        socket_settle($change);
    }
}

/** Waits while the program is changed. Gives back the change when this request is the one that tries the new program. */
function socket_door($gate)
{
    $until = time() + 25;
    while (true) {
        $change = socket_change();
        if ($change === null) {
            @flock($gate, LOCK_SH);
            clearstatcache();
            if (! is_file(__DIR__.'/data-update.php')) {
                return null;
            }
            if (socket_change() === null) {
                // Nothing that could be gone on with
                @unlink(__DIR__.'/data-update.php');

                return null;
            }
            @flock($gate, LOCK_UN);
        } elseif ($change['phase'] === 'wait') {
            if ($change['at'] < time() - 60) {
                // Who wanted to change it is gone, and nothing was changed
                @unlink(__DIR__.'/data-update.php');
            }
        } elseif (@flock($gate, LOCK_EX | LOCK_NB)) {
            // Nobody else is at it. What stands in the note may have changed in between.
            $change = socket_change();
            if ($change !== null && $change['phase'] === 'trial') {
                $change['tries'] = (isset($change['tries']) ? $change['tries'] : 0) + 1;
                if ($change['tries'] <= 3 && socket_note('trial', $change)) {
                    return $change;
                }
                socket_back($change, 'The new version was stopped three times before it could answer.');
            } elseif ($change !== null && $change['phase'] !== 'wait') {
                socket_settle($change);
            }
            @flock($gate, LOCK_UN);
        }
        if (time() > $until) {
            header('HTTP/1.1 503 Service Unavailable');
            header('Retry-After: 5');
            header('Content-Type: application/json');
            header('Cache-Control: no-store');
            echo '{"message":"Socket is being updated. Try again in a moment.","code":"updating"}';
            exit;
        }
        usleep(150000);
    }
}

$socketGate = @fopen(__FILE__, 'r');
$socketTrial = null;
if ($socketGate !== false && $root === __DIR__.'/system') {
    $busy = 0;
    $free = @flock($socketGate, LOCK_SH | LOCK_NB, $busy);
    clearstatcache(true, __DIR__.'/data-update.php');
    if ($busy || is_file(__DIR__.'/data-update.php')) {
        $free && @flock($socketGate, LOCK_UN);
        $socketTrial = socket_door($socketGate);
    }
}

// PHP keeps the program that it has read, on some hosts for minutes after an update. Old and new parts would then work
// together that don't fit. So the note on what was unpacked is read from the disk too, and when it says something else, PHP
// reads everything again.
$about = $root.'/package.php';
$unpacked = is_file($about) ? (string) @file_get_contents($about) : '';
if ($unpacked !== '') {
    try {
        $known = (array) require $about;
    } catch (Throwable $error) {
        // It is being written at this moment. The next request looks again.
        $known = [];
    }
    foreach ($known as $said) {
        if ($socketTrial !== null || strpos($unpacked, "'".$said."'") === false) {
            @ini_set('opcache.enable', '0');
            function_exists('opcache_reset') && @opcache_reset();
            break;
        }
    }
}

if ($socketTrial !== null) {
    @set_time_limit(300);
    ignore_user_abort(true);
    register_shutdown_function(function () use (&$socketTrial) {
        if ($socketTrial !== null) {
            // It ended before it could answer
            $last = error_get_last();
            socket_back($socketTrial, $last !== null && ($last['type'] & (E_ERROR | E_PARSE | E_CORE_ERROR | E_COMPILE_ERROR | E_USER_ERROR | E_RECOVERABLE_ERROR)) ? $last['message'] : 'The new version ended before it could answer.');
        }
    });
    try {
        require $root.'/vendor/autoload.php';
        App\Socket\Install::boot($root, __DIR__);
        $app = require $root.'/bootstrap/app.php';
        $app->make('Illuminate\Contracts\Http\Kernel')->bootstrap();
        App\Socket\Updater::prove($socketTrial);
        $socketWhy = null;
    } catch (Throwable $error) {
        $socketWhy = $error->getMessage();
    }
    $change = $socketTrial;
    $socketTrial = null;
    if ($socketWhy !== null) {
        socket_back($change, $socketWhy);
    } else {
        // It answers. From here on it is the program, and the old one may go.
        foreach (array('.htaccess', '.user.ini', 'INSTALL.txt', 'index.php') as $name) {
            $file = __DIR__.'/'.$change['folder'].'/front/'.$name.'.txt';
            is_file($file) && @rename($file, __DIR__.'/'.$name);
        }
        socket_ended($change, null);
        @flock($socketGate, LOCK_SH);
        if (! defined('SOCKET_DOOR')) {
            // Whoever asked gets an answer, already from the new program
            $app->handleRequest(Illuminate\Http\Request::capture());
        }

        return;
    }
    header('HTTP/1.1 503 Service Unavailable');
    header('Retry-After: 1');
    header('Content-Type: application/json');
    header('Cache-Control: no-store');
    echo '{"message":"An update of Socket did not work, and the version from before is back. Try again.","code":"updating"}';
    exit;
}

if (defined('SOCKET_DOOR')) {
    // A command came for the change alone, see artisan
    return;
}

require $root.'/vendor/autoload.php';

try {
    App\Socket\Install::boot($root, __DIR__);
} catch (App\Socket\NotWritable $error) {
    $error->show();
}

/** @var Illuminate\Foundation\Application $app */
$app = require $root.'/bootstrap/app.php';

$app->handleRequest(Illuminate\Http\Request::capture());
