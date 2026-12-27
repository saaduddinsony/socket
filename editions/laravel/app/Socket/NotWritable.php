<?php

namespace App\Socket;

/** The host does not let Socket keep its files. The message is for the owner, and visitors may read it too. */
final class NotWritable extends \RuntimeException
{
    /** Ends the request before Laravel starts, which needs the same files */
    public function show(): never
    {
        $text = $this->getMessage().(preg_match('/disk space|permission/', $this->getMessage()) ? '' : '. In your host\'s File Manager, see that the folder belongs to your account with permission 755, and that the account has disk space left').'.';
        header('HTTP/1.1 503 Service Unavailable');
        header('Cache-Control: no-store');
        if (! str_contains($_SERVER['HTTP_ACCEPT'] ?? '', 'text/html')) {
            header('Content-Type: application/json');
            echo json_encode(['message' => $text], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
            exit;
        }
        header('Content-Type: text/html; charset=utf-8');
        echo '<!doctype html><meta name="viewport" content="width=device-width"><title>Socket</title><body style="font:16px/1.6 system-ui;max-width:36rem;margin:4rem auto;padding:0 1rem">'
            .'<h1 style="font-size:1.4rem">Socket cannot start on this host yet</h1><p>'.htmlspecialchars($text).'</p>';
        exit;
    }
}
