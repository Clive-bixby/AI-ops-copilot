# Backup and restore

A logical backup you have never restored is a file, not a backup. This document
describes the procedure and the two scripts that perform and verify it, and it
was itself executed against a disposable database (see §6).

The deployment notes rely on Neon's 6-hour restore window. That covers a provider
mistake; it does not cover a bad migration, a mistaken `DELETE`, or a
self-hosted database at all. This is the part you control.

---

## 1. What a dump contains

`pg_dump --format=custom` captures:

- the schema (tables, indexes, constraints, the `schema_migrations` ledger),
- the rows, including `source_chunks.embedding` — pgvector values are ordinary
  columns to the dumper,
- sequences and their current values.

It does **not** capture:

- roles, passwords or grants (`--no-owner --no-privileges` makes this explicit),
- the `vector` extension binary. The target must be able to
  `CREATE EXTENSION vector`; Neon, Supabase and `pgvector/pgvector:pg16` all can,
- anything outside the database: uploaded originals on the `uploads` volume,
  provider API keys, `.env` files.

The uploads volume is a scratch area: a document's text is stored in the database
once parsed, and the original is deleted after indexing or after the final failed
attempt. Restoring the database restores what the product shows; it does not
restore a file that was only needed during ingestion.

## 2. Taking a backup

```bash
DATABASE_URL='postgres://…' node scripts/db-backup.mjs
# or
node scripts/db-backup.mjs --url 'postgres://…' --out backups/2026-11-26.dump
```

Quiesce writes first if you can: stop the API and worker, or accept that the dump
is a consistent snapshot of one transaction's start and later changes are not in
it. `pg_dump` alone is consistent; a running deployment simply means the dump is
true as of its start.

The script:

1. uses `pg_dump` from `PATH`, or runs the same command in
   `pgvector/pgvector:pg16` through Docker when the client tools are absent (a
   Windows laptop, a CI runner with only Docker),
2. writes `--format=custom --no-owner --no-privileges`,
3. **verifies the artefact**: it must be non-empty and `pg_restore --list` must
   report at least ten objects. An exit status is not evidence that a dump is
   usable.

Keep dumps out of the repository: `backups/` is not tracked.

## 3. Restoring

Restore into an **empty** database. `db-restore-verify.mjs` refuses to run when
`schema_migrations` already exists, because a partial merge is worse than a
refusal.

```bash
# 1. Create an empty database on the target server
createdb -h … -U … opspilot_restore

# 2. Restore and verify, comparing against the source when you still have it
node scripts/db-restore-verify.mjs \
  --dump backups/2026-11-26.dump \
  --url 'postgres://…/opspilot_restore' \
  --compare 'postgres://…/opspilot'
```

The script restores, then checks:

| Check | Why it is there |
|---|---|
| `schema_migrations` is non-empty | a dump that restores tables but not the ledger will make the next `db:migrate` re-run every migration |
| the `vector` extension is installed | without it every retrieval query fails, and the failure appears at request time, not restore time |
| `SELECT embedding <=> embedding` returns `0` | proves pgvector actually works on the restored data, not just that the column exists |
| row counts match `--compare` | catches a partial restore, a skipped table, or a dump taken from the wrong database |

Then migrate, which should be a no-op, and check the API:

```bash
DATABASE_URL='postgres://…/opspilot_restore' npm --prefix apps/api run db:migrate
DATABASE_URL='postgres://…/opspilot_restore' npm --prefix apps/api run start
curl -fsS http://127.0.0.1:3000/ready
```

After a restore, uploads that were queued but not yet indexed have no original on
disk. Those jobs fail once, with `Uploaded file could not be found`, and the
document can be uploaded again; nothing else needs repair.

## 4. Point-in-time needs

A logical dump is a point-in-time copy taken when it ran. Continuous recovery
(a restore to 14:32 yesterday) is a provider feature: Neon's restore window,
Supabase's PITR add-on, or `archive_command` + WAL on a self-hosted server. Take a
dump before every migration regardless — it is the copy that works when the
provider's feature is the thing that failed.

## 5. Schedule and retention

At minimum: before every migration, and nightly. `.github/workflows/backup.yml`
keeps **14 daily encrypted artefacts** in GitHub Actions, which is off the
database host (§7). A dump on the same disk as the database is not a backup. A
monthly copy on separate storage is still worth taking by hand; nothing here
automates that, and a script that guesses a destination is worse than a
documented step you perform.

## 6. The drill, as executed

Run on 2026-11-26 against two disposable `pgvector/pgvector:pg16` containers on
this machine, using the Docker engine (no Postgres client tools on the host):

```bash
docker run -d --name opspilot-m4-db -e POSTGRES_USER=ops -e POSTGRES_PASSWORD=ops \
  -e POSTGRES_DB=opspilot -p 55435:5432 pgvector/pgvector:pg16
DATABASE_URL='postgres://ops:ops@127.0.0.1:55435/opspilot' npm --prefix apps/api run db:migrate
# … register a tenant, ingest a document (the seeded corpus) …
node scripts/db-backup.mjs --url 'postgres://ops:ops@127.0.0.1:55435/opspilot'
docker exec opspilot-m4-db createdb -U ops opspilot_restore
node scripts/db-restore-verify.mjs \
  --dump backups/….dump \
  --url 'postgres://ops:ops@127.0.0.1:55435/opspilot_restore' \
  --compare 'postgres://ops:ops@127.0.0.1:55435/opspilot'
```

Recorded output (the scripts chose the Docker engine themselves, because the host
has no Postgres client tools):

```
$ node scripts/db-backup.mjs --url postgres://ops:***@127.0.0.1:55435/opspilot --out backups/m4-drill.dump
{"message":"db.backup.started","engine":"docker","target":"…\\backups\\m4-drill.dump","database":"opspilot"}
{"message":"db.backup.verified","target":"…\\backups\\m4-drill.dump","bytes":84964,"objects":177}

$ node scripts/db-restore-verify.mjs --dump backups/m4-drill.dump \
    --url postgres://ops:***@127.0.0.1:55435/opspilot_restore \
    --compare postgres://ops:***@127.0.0.1:55435/opspilot
{"message":"db.restore.verified","engine":"docker","schemaMigrations":10,
 "vectorExtension":"0.8.7","distanceQuery":"ok",
 "counts":{"schema_migrations":10,"organizations":1,"users":1,"documents":1,
           "source_chunks":1,"investigations":1,"ingestion_jobs":0},
 "comparedWith":"opspilot","countsMatch":true}
```

The source database held one organization, one user, one document, one indexed
chunk (a 768-dimension vector, so the distance query had something real to
compare) and one investigation created through the running API. The refusal path
was exercised too: pointing the verifier at the populated source database exits
1 with `the target database already has 19 tables in schema public`.

The containers were removed afterwards. This drill is the only evidence that the
procedure works, and re-running it after a schema change is cheaper than
discovering the first problem during an incident. §7 is the same drill as a CI
job, so it no longer depends on someone remembering to run it.

## 7. The encrypted backup workflow

`.github/workflows/backup.yml` runs by **manual dispatch only**. There is no
`schedule:` block, deliberately: a nightly job that writes to a destination
nobody has reviewed is not a backup policy. Enabling it is a one-line change,
listed in §7.3.

Two jobs, one input:

| Input | Job | What it touches |
|---|---|---|
| `drill` (default) | `drill` | a throwaway `pgvector/pgvector:pg16` service container — no secret |
| `production` | `backup` | `secrets.DATABASE_URL_UNPOOLED`, encrypted with `secrets.BACKUP_AGE_RECIPIENT` |

### 7.1 The drill

`drill` proves the whole pipeline without a secret and without production data:

1. install `postgresql-client-16` and `age` (the scripts then use the local
   engine, not Docker). The client major is pinned to the server's: a 17 client
   writes `SET transaction_timeout = 0`, which a 16 server rejects, and the
   restore then exits 1 on an artefact that is otherwise fine,
2. migrate the service container's database (`npm run db:migrate`),
3. insert one organization, user, document and 768-dimension chunk — a migrated
   but empty schema cannot answer the questions the drill asks,
4. `scripts/db-backup.mjs` dumps it and self-verifies the dump,
5. `age-keygen` makes a **throwaway** identity in `$RUNNER_TEMP`, outside the
   workspace, so it cannot be uploaded,
6. the plaintext dump is deleted, and the job fails if `pg_restore --list` can
   still read the artefact — that would mean it was never encrypted,
7. only the `.age` file is uploaded, as `opspilot-backup-drill-<run id>`,
8. the artefact is decrypted with the throwaway identity, restored into a second
   empty database, and `scripts/db-restore-verify.mjs --compare` requires the row
   counts to match and a pgvector distance query to return `0`.

The dump is encrypted before it is written anywhere durable, so a failed run
leaves nothing readable behind: the plaintext exists only inside the job's
workspace for the seconds between `pg_dump` and `age`.

### 7.2 The production path

`backup` is the job a schedule would run:

- `pg_dump` over the **direct** (unpooled) connection — Neon's pooled endpoint
  cannot serve `pg_dump`, the same rule migrations follow,
- `age -r "$BACKUP_AGE_RECIPIENT"`, so the private key never exists in Actions
  and never leaves the machine that generated it,
- file name `opspilot-backup-<UTC stamp>-<run id>.dump.age`, a fresh name every
  run: an artefact is never overwritten, so a bad night cannot take the last
  known-good dump with it,
- `retention-days: 14`, the `.age` file only, `if-no-files-found: error`,
- no `set -x`, and the dump is never printed. `db-backup.mjs` prints a redacted
  database name, not the connection string.

**It has not been run.** The repository has no secrets and no production
credential has been touched. Its first run needs two repository secrets:

| Secret | Value |
|---|---|
| `BACKUP_AGE_RECIPIENT` | the **public** key (`age1…`) of a keypair you generate and keep offline |
| `DATABASE_URL_UNPOOLED` | the direct connection string for the production branch |

```bash
age-keygen -o ~/opspilot-backup-identity.txt   # prints "# public key: age1…"
gh secret set BACKUP_AGE_RECIPIENT             # paste the public key
gh secret set DATABASE_URL_UNPOOLED            # paste the direct URL
```

The identity file is the only thing that can decrypt a backup. Keep two copies,
offline. It does not belong in this repository, in Actions, or in a chat.

### 7.3 Enabling the nightly run, later

Dispatch the production job by hand once first, so the first scheduled run is not
also the first run of that job. Then add:

```yaml
on:
  schedule:
    - cron: "17 3 * * *"   # 03:17 UTC daily
```

`workflow_dispatch` stays useful after that: it is how an out-of-band copy is
taken before a migration.

### 7.4 Restoring a production artefact

```bash
gh run download <run-id> --name opspilot-backup-<run-id>
age --decrypt --identity ~/opspilot-backup-identity.txt \
  --output opspilot.dump opspilot-backup-<UTC stamp>-<run id>.dump.age
node scripts/db-restore-verify.mjs --dump opspilot.dump \
  --url 'postgres://…/opspilot_restore'
```

A dump has to exist as a file to be restored, so it does on whichever machine you
decrypt on. Delete it afterwards; the artefact in Actions stays encrypted, and
the identity that could read it is not on that machine unless you put it there.

### 7.5 The drill, as executed in CI (2026-12-02)

Run `46868300178` on `main`, dispatched by hand — the job the schedule would
run, against the throwaway container. Every step passed, and this is what it
reported:

```
pg_dump (PostgreSQL) 16.16 (Ubuntu 16.16-1.pgdg24.04+1)
{"message":"db.backup.started","engine":"local","target":"…/artifacts/drill.dump","database":"opspilot"}
{"message":"db.backup.verified","bytes":84507,"objects":177}

artifact opspilot-backup-drill-46868300178   84895 bytes   expired=false

{"message":"db.restore.verified","engine":"local","schemaMigrations":10,
 "vectorExtension":"0.8.7","distanceQuery":"ok",
 "counts":{"schema_migrations":10,"organizations":1,"users":1,"documents":1,
           "source_chunks":1,"investigations":0,"ingestion_jobs":0},
 "comparedWith":"opspilot","countsMatch":true}
```

The artefact is the larger of the two, 84 895 bytes against the dump's 84 507:
the `age` header and envelope are added on top of the archive. The job asserts
that `pg_restore --list` **cannot** read the uploaded file, which is the evidence
that what left the runner was encrypted. The restore ran from the
decrypted copy into an empty database and matched the source row for row.

Three failures had to be fixed before this run, and each is recorded here because
each would have been discovered during an incident otherwise:

| Symptom | Cause |
|---|---|
| `documents_processed_at_check` | the drill's own document row was `processed` without `processed_at` |
| exit 1 with no message | `age-keygen` prints `Public key: age1…` to stderr; the `# public key:` line only exists inside the key file, so the recipient was empty |
| `unrecognized configuration parameter "transaction_timeout"` | the runner's `pg_dump` was 17 against a 16 server; the archive carried a `SET` the server rejects, and `pg_restore` exited 1 on a restore that had otherwise completed |

The last one is why both jobs install `postgresql-client-16` on `ubuntu-24.04`:
a client newer than the server produces an artefact that is silently
un-restorable, which is worse than a failed dump.
