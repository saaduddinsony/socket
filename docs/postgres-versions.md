# Postgres 15 and 17

How Socket chooses a Postgres version, and how to move a self-hosted project from 15 to 17.

A new server and a new project start with Postgres 17. An existing one keeps the version it has: **no update of Socket ever moves a database by itself.** To move, open **Database > Postgres version** in the project:

1. **Check this project** looks for anything that would stop the move, such as an extension that Postgres 17 does not have (`timescaledb`, `plv8`) or too little disk space, and says how long the project will not answer. It changes nothing.
2. **Move to Postgres 17** makes a backup, copies everything into a new database beside the old one, compares every table, and only then switches. Addresses, passwords and API keys stay the same. A database of a few hundred megabytes takes about a minute, and a larger one about a minute more for every gigabyte.
3. If anything goes wrong on the way, or the server restarts in the middle, the project goes on with its old database.

The old database stays on the server, not in use, until you press **Remove the old database**. Until then **Go back to Postgres 15** returns to it. Everything written since the move is not in the old database: Socket puts it into a backup first, which you can download or restore into a new project.

The move needs free disk space of about twice the database, plus 1 GB, and 2 GB more the first time for the download. Each project with a stack of its own moves separately. The first project's database also holds Socket's own records, so the dashboard cannot save anything during its move, and going back forgets projects made since (their containers and data stay).

`SOCKET_POSTGRES=17` in `.env` is for a server that is being set up. Never add it to one that has data: Postgres 17 cannot open the files of 15, and Socket refuses to start with a message that says so.

A backup made on 15 can be restored on 17, but not the other way round.

A read copy only follows a database of its own version, so delete the copies of a project before it moves, and make them again afterwards. A branch keeps the version it has. Pipelines of the project stop and ask to start over. Projects on a joined server cannot move yet: restore a backup of one into a new project on the main server, and move that one.
