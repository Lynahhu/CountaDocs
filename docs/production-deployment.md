# VPS deployment

This application uses hosted Supabase; Docker does not need to run Supabase/Postgres.

1. Copy `.env.production.example` to `.env.production` and fill the Supabase and HTTPS values.
2. Point DNS for `SITE_ADDRESS` at the VPS.
3. Open ports 80 and 443.
4. Run `docker compose up -d --build`.

Caddy obtains and renews certificates automatically. For public deployment set `SITE_ADDRESS=app.example.com` and `NEXT_PUBLIC_APP_URL=https://app.example.com`.

Before deploying, copy every server-only variable used by the app (SMTP, Stripe, push/VAPID, Gammal, Supabase service role, etc.) into `.env.production`. `.env.production.example` is intentionally incomplete. Never put service-role or SMTP keys in `NEXT_PUBLIC_*`.

## Pairing

`POST /api/pairing/issue` requires a manager session and returns a live-origin 60-second QR/link. `/pairing?token=...` consumes it once.

This is a same-origin server handoff, not by itself an authenticated workspace login or membership grant. Existing staff authentication/workspace pairing must still complete after the handoff. For multiple app replicas or restarts, the lightweight in-memory implementation needs Redis/shared storage or sticky one-instance deployment.

## Manager-PC pull backup

Hosted Supabase Storage is not a VPS folder. The manager-PC script pulls database and Storage objects over HTTPS:

```powershell
.\scripts\backup-manager.ps1 `
  -DatabaseUrl "postgresql://postgres:[PASSWORD]@db.[PROJECT].supabase.co:5432/postgres" `
  -SupabaseUrl "https://[PROJECT].supabase.co"
```

Install PostgreSQL client tools, Node.js, and 7-Zip. Store the service-role key and encryption password in a Windows credential manager/secret prompt rather than a scheduled-task command line when possible.

The script only reads Supabase and writes dated encrypted archives to the manager PC. It does not push, synchronize, or receive changes to the live server. Supabase Storage API credentials must be allowed to list/read the buckets. Direct database credentials and network allow rules are Supabase/VPS-specific.
