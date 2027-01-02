<?php isset($checks) || exit; ?>
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Set up Socket</title>
<style>
:root{--bg:#121212;--card:#1b1b1b;--line:#2e2e2e;--text:#ededed;--soft:#a0a0a0;--field:#232323;--accent:#3ecf8e;--ink:#04120b;--bad:#f2705c;--warn:#e5a54b}
@media (prefers-color-scheme:light){:root{--bg:#f8f8f8;--card:#fff;--line:#e2e2e2;--text:#171717;--soft:#656565;--field:#fff;--accent:#12885a;--ink:#fff;--bad:#c23a26;--warn:#93610d}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:34rem;margin:0 auto;padding:3rem 1.25rem 5rem}
h1{font-size:1.5rem;font-weight:600;letter-spacing:-.01em;margin:0 0 .35rem}
.lead{color:var(--soft);margin:0 0 2rem}
section{border-top:1px solid var(--line);padding:1.5rem 0}
h2{font-size:1rem;font-weight:600;margin:0 0 .25rem}
section>p{color:var(--soft);margin:0 0 1rem}
label{display:block;margin:.9rem 0 .3rem;font-size:.875rem}
input,select{width:100%;height:2.6rem;padding:0 .75rem;border:1px solid var(--line);border-radius:6px;background:var(--field);color:var(--text);font:inherit;font-size:1rem}
input:focus-visible,select:focus-visible,button:focus-visible,summary:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.two{display:grid;grid-template-columns:1fr 7rem;gap:.75rem}
.hint{color:var(--soft);font-size:.8125rem;margin:.3rem 0 0}
button{height:2.6rem;padding:0 1.1rem;border:0;border-radius:6px;background:var(--accent);color:var(--ink);font:inherit;font-weight:600;cursor:pointer}
button.quiet{background:transparent;color:var(--text);border:1px solid var(--line);font-weight:500}
button[disabled]{opacity:.55;cursor:default}
code{font:.875em ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--field);border:1px solid var(--line);border-radius:4px;padding:.1em .35em;overflow-wrap:anywhere}
ul{list-style:none;margin:0;padding:0}
li{padding:.35rem 0 .35rem 1.6rem;position:relative}
li::before{content:"✓";position:absolute;left:0;color:var(--accent)}
li.warn::before{content:"!";color:var(--warn);font-weight:700;left:.25rem}
li.bad::before{content:"✕";color:var(--bad)}
li small{display:block;color:var(--soft)}
.say{margin:1rem 0 0;min-height:1.5rem}
.say.bad{color:var(--bad)}.say.good{color:var(--accent)}
summary{cursor:pointer;color:var(--soft);font-size:.875rem;margin-top:1rem}
.row{display:flex;gap:.75rem;flex-wrap:wrap;align-items:center;margin-top:1.25rem}
[hidden]{display:none!important}
a{color:var(--accent)}
.copy{display:flex;gap:.5rem;align-items:center;margin:.5rem 0 1rem}
.copy input{font:.8125rem ui-monospace,Menlo,monospace}
</style>
</head>
<body>
<main>
<div id="form">
<h1>Set up Socket</h1>
<p class="lead">You need a database and two minutes. Everything can be changed later.</p>

<section aria-labelledby="h-host">
<h2 id="h-host">This host</h2>
<ul id="checks">
<?php foreach ($checks as $check) { ?>
<li class="<?= e($check['ok'] ? '' : ($check['must'] ? 'bad' : 'warn')) ?>"><?= e($check['name']) ?><?php if ($check['note'] !== '') { ?><small><?= e($check['note']) ?></small><?php } ?></li>
<?php } ?>
</ul>
</section>

<form id="setup" method="post" action="<?= e($base) ?>/install/run" autocomplete="off">
<section aria-labelledby="h-code">
<h2 id="h-code">Setup code</h2>
<p>It shows that this website is yours. In your host's File Manager, open the file <code><?= e($file) ?></code> and copy the code here.</p>
<label for="code">Code</label>
<input id="code" name="code" required placeholder="ABCD-2345" autocapitalize="characters" spellcheck="false">
</section>

<section aria-labelledby="h-db">
<h2 id="h-db">Database</h2>
<p>In your hosting panel, make a database and a user for it with all privileges. On cPanel that is under MySQL Databases, elsewhere under Databases.</p>
<?php if (count(array_intersect($drivers, ['mysql', 'pgsql'])) > 1) { ?>
<label for="driver">Kind</label>
<select id="driver" name="driver"><option value="mysql">MySQL or MariaDB</option><option value="pgsql">PostgreSQL</option></select>
<?php } else { ?>
<input type="hidden" name="driver" value="<?= e(in_array('mysql', $drivers) ? 'mysql' : 'pgsql') ?>">
<?php } ?>
<label for="database">Database name</label>
<input id="database" name="database" required spellcheck="false" autocapitalize="off">
<label for="user">Database user</label>
<input id="user" name="user" required spellcheck="false" autocapitalize="off">
<label for="password">Password of that user</label>
<input id="password" name="password" type="password" autocomplete="off">
<details><summary>The database is on another server</summary>
<div class="two"><div><label for="host">Server</label><input id="host" name="host" value="localhost" spellcheck="false" autocapitalize="off"></div>
<div><label for="port">Port</label><input id="port" name="port" inputmode="numeric" placeholder="3306"></div></div>
</details>
<div class="row"><button type="button" class="quiet" id="try">Test the connection</button></div>
<p class="say" id="say-db" role="status"></p>
</section>

<section aria-labelledby="h-login">
<h2 id="h-login">Your login</h2>
<p>For the dashboard. Whoever has it can read and change everything.</p>
<label for="login">User name</label>
<input id="login" name="login" required minlength="3" autocomplete="username" autocapitalize="off" spellcheck="false">
<label for="login_password">Password</label>
<input id="login_password" name="login_password" type="password" required minlength="10" autocomplete="new-password">
<p class="hint">At least 10 letters and digits.</p>
</section>

<div class="row"><button id="go" disabled>Install Socket</button></div>
<p class="say" id="say" role="status">This page is not ready yet. If this text stays, turn on JavaScript or load the page again.</p>
</form>
</div>

<div id="done" hidden>
<h1 tabindex="-1" id="ready">Socket is ready</h1>
<p class="lead">You are signed in. One more thing is worth doing now.</p>
<section>
<h2>Let it run once a minute</h2>
<p>Scheduled jobs, webhooks and clean-up then happen on time, even when nobody visits. In your hosting panel, open Cron Jobs, choose once per minute, and paste this command:</p>
<div class="copy"><input id="command" readonly aria-label="Cron command"><button type="button" class="quiet" data-copy="command">Copy</button></div>
<p>If your host's cron only opens web addresses, use this one:</p>
<div class="copy"><input id="cron" readonly aria-label="Cron address"><button type="button" class="quiet" data-copy="cron">Copy</button></div>
</section>
<div class="row"><a href="<?= e($base) ?>/"><button type="button">Open the dashboard</button></a></div>
</div>
<p class="hint">Socket <?= e(\App\Socket\Package::name()) ?></p>
</main>
<script>
const base = <?= json_encode($base, JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_THROW_ON_ERROR) ?>, probes = <?= json_encode($probes, JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_THROW_ON_ERROR) ?>, advice = <?= json_encode($advice, JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_THROW_ON_ERROR) ?>, $ = (id) => document.getElementById(id)
const say = (id, text, kind = '') => { $(id).textContent = text; $(id).className = 'say ' + kind }
const send = async (step) => {
  const response = await fetch(base + '/install/' + step, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.fromEntries(new FormData($('setup')))) })
  const answer = await response.json().catch(() => ({ message: 'The server did not answer as expected (' + response.status + '). Load the page again.' }))
  if (!response.ok) throw new Error(answer.message)
  return answer
}
$('try').onclick = async (event) => {
  event.target.disabled = true
  say('say-db', 'Trying…')
  try { const found = await send('database'); say('say-db', `Connected to ${found.name} ${found.version}.`, 'good') } catch (error) { say('say-db', error.message, 'bad') }
  event.target.disabled = false
}
let blocked = <?= json_encode(count(array_filter($checks, fn ($check) => ! $check['ok'] && $check['must'])) > 0, JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_THROW_ON_ERROR) ?>;
$('setup').onsubmit = async (event) => {
  event.preventDefault()
  $('go').disabled = true
  say('say', 'Making the tables. This takes up to a minute…')
  try {
    const done = await send('run')
    $('command').value = done.command
    $('cron').value = done.cron
    $('form').hidden = true
    $('done').hidden = false
    $('ready').focus()
  } catch (error) { say('say', error.message, 'bad'); $('go').disabled = blocked }
}
for (const button of document.querySelectorAll('[data-copy]')) button.onclick = async () => {
  const field = $(button.dataset.copy)
  field.select()
  try { await navigator.clipboard.writeText(field.value) } catch { document.execCommand('copy') }
  button.textContent = 'Copied'
  setTimeout(() => (button.textContent = 'Copy'), 2000)
}
// The server must not show what is not for visitors. Only a browser can find that out.
Promise.all(probes.map((path) => fetch(base + '/' + path, { cache: 'no-store' }).then(async (r) => r.ok && /socket-probe/.test(await r.text())).catch(() => false))).then((open) => {
  if (!open.includes(true)) return
  blocked = true
  $('go').disabled = true
  const item = document.createElement('li')
  item.className = 'bad'
  item.innerHTML = 'Files that must stay closed can be opened<small></small>'
  item.querySelector('small').textContent = advice
  $('checks').append(item)
})
// Only now, when everything above has run: a form without it would do nothing that anybody can see
$('go').disabled = blocked
say('say', '')
</script>
</body>
</html>
