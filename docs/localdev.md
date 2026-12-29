# Local development setup for NDA

Follow instructions in readme. The `.env`-bits need adjustment:

## Set up github app

https://github.com/settings/apps/

Access rights (might be more?):
```
commit status: RO
Contents: RO
Pull requests: RO
```

## Local database

```shell
docker-compose up -d
```

Remove it:

```shell
docker-compose down -v
```

This will give you: `DATABASE_URL=postgresql://nda:nda@localhost:5431/nda`

NOTE: That it answers on port **5431**, in order to avoid coming into conflict with VISE and KISS. 

## Run migrate

`pnpm run db:migrate`