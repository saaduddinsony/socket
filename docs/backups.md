# Backups, restore and point-in-time recovery

How Socket backs up a self-hosted server, and how to get data back. Everything here is in the
dashboard under **Database > Backups** of a project, and on the server as a script.

Socket backs up every project every 24 hours and keeps each backup for 7 days. Change that with `SOCKET_BACKUP_INTERVAL_HOURS` and `SOCKET_BACKUP_RETENTION_DAYS` in `.env`. A backup holds the database (tables, users, sign-in data, Socket's own tables), the uploaded files and the tables of analytics buckets. Files are kept as second names for the same data inside the files volume, so they take no extra space. While a project's files are in an outside S3 bucket, its backups hold the database only. Protect that bucket at your S3 service.

Under **Database > Backups** you can:

- make a backup now and watch its steps,
- **restore** a backup into the project. The data from before the restore is kept for 3 days (`SOCKET_RESTORE_UNDO_DAYS`), and **Undo restore** brings it back. Files are only ever added, never removed,
- restore a backup **into a new project**, to look at it without touching the running one,
- download or delete a backup.

**Copies off the server.** Backups on the server are lost with the server. On the same page, enter any S3-compatible storage (Amazon S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO): every backup is then encrypted on the server and copied there. Socket shows the backup key once. Keep it somewhere else, because nobody can read the copies without it. Scheduled copies stay 30 days (`SOCKET_BACKUP_OFFSITE_RETENTION_DAYS`).

**Going back to any minute.** Between two backups a mistake can still cost hours. Turn on **Go back to any minute** on the same page, per project: the database then saves every change it makes (with WAL-G), and you can put the project back to any second since, or open that moment in a new project. It restarts the database once when turned on. Changes are kept for 7 days (`SOCKET_PITR_DAYS`) and may use up to 10 GB of disk per project (`SOCKET_PITR_MAX_GB`). When that space is full, saving pauses and the page says so; the disk is never filled. Saved changes stay on the server, so off-server copies still come from backups.

**Restoring on another server.** Install Socket there, open **Database > Backups**, enter the same storage details and the backup key of the old server, and restore. Tables, users and their passwords, Vault secrets and files come back. So do database roles you made, which can't sign in until you give them a password. The new server keeps its own API keys; the page shows the old server's keys in case your apps still carry them.

When the dashboard is not reachable, a backup on the server can also be restored from the command line. Without a name it lists the backups:

```bash
./restore-backup.sh socket-20261226T030000Z-scheduled.dump
```

The current database is renamed and kept, not overwritten. If the restore fails, everything stays as it was. For a backup made on this server it also puts back deleted files, as the dashboard does.

When you copy uploaded files to another server, keep their extended attributes: Storage holds each file's content type there, and a file without them answers downloads with a 500 error.

```bash
tar --xattrs --xattrs-include='user.*' -czf files.tgz -C /path/to/files .
```

If files were already copied without them, this checks every file against the database and writes the attributes back. It never changes or deletes a file:

```bash
./repair-storage-files.sh         # check
./repair-storage-files.sh --fix   # repair
```

To see what a project's API can reach without a rule of yours in between, for example after you imported or uploaded a database, run this. It only lists, with a statement to close each:

```bash
bash list-open-to-api.sh                  # the first project
bash list-open-to-api.sh --project <id>   # another one
```
