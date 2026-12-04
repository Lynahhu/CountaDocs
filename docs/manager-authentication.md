# Manager authentication and access

## Initial setup

1. Apply the migrations in dependency order, only after reviewing and approving them:
   - `supabase/migrations/20261203000003_verified_workspace_subscriptions.sql`
   - `supabase/migrations/20261204000000_link_verified_checkouts_after_signin.sql`
   - `supabase/migrations/20261204000001_manager_email_allowlist.sql`
   These migrations add subscription-claim schema and manager authorization without deleting or rewriting business rows. The last migration is tailored to the hosted database's integer client IDs; do not rerun older baseline migrations against the hosted database without checking its actual schema.
2. Set `SUPABASE_SERVICE_ROLE_KEY` and `COUNTADOCS_BOOTSTRAP_ADMIN_EMAIL` as server-only website environment variables. Never expose them with a `NEXT_PUBLIC_` prefix or in the phone app.
3. Sign in once using the bootstrap email. If both administrator and manager allowlists are empty, its first code request adds that address as the initial platform administrator only. Remove `COUNTADOCS_BOOTSTRAP_ADMIN_EMAIL` after this bootstrap.
4. The platform administrator signs in at the website and is routed to `/admin`, where they can add or remove authorized manager emails. Platform administrators are not managers and cannot access manager business data. Managers sign in at `/` and retain the existing dashboard and business operations.
5. Emails are matched case-insensitively. If the manager allowlist is empty, the app denies manager sign-in.
6. In Supabase **Authentication → Hooks → Custom Access Token Hook**, enable `public.restrict_manager_email_access`. This rejects unlisted manager email-code sign-ins made directly against Supabase and prevents a removed manager from refreshing a session. Platform administrators are authorized separately; password authentication for client accounts remains separate.

The first administrator is provisioned from the server environment because no account can access an empty admin list. Once bootstrapped, the manager allowlist is managed in the dashboard; manager email addresses are not stored in source code.

## Email codes

In the hosted Supabase project, set **Authentication → Sign In / Providers → Email → Email OTP expiration** to **600 seconds**. Supabase consumes email OTPs when successfully verified, so each code is single-use. The website verifies codes server-side and only accepts six digits.

For local Supabase CLI projects, `supabase/config.toml` sets a six-digit OTP with a 600-second expiry. Hosted projects also need both the **Magic Link or OTP** and **Confirm Sign Up** email templates to include `{{ .Token }}` so existing and newly created users receive a code.

## Trusted devices

Each new manager sign-in requires the six-digit email code, including on a new device. After verification, the server records that Supabase session and sets a 30-day expiry. The manager database policies and server endpoints check this record, and the access-token hook rejects refreshes for expired or revoked sessions. The browser also signs out at the server-reported expiry; changing browser storage cannot extend access.

Managers can sign out at any time from Settings. The platform administrator can revoke a manager's active sessions from `/admin`; the manager must verify a new email code to sign in again. This manager-only expiry does not change client-member session durations.

The manager session registry is added by `20261204000001_manager_email_allowlist.sql`. Apply the approved migration before deploying the matching application code. Existing manager sessions are not backfilled into the registry, so managers with sessions from before rollout will need to verify their email once after the migration.

## Access enforcement

The request-code and code-verification endpoints check the allowlist. The access-token hook and manager-specific database policies also check both the allowlist and registered session, so an empty manager allowlist denies manager access and removing an address blocks manager workspace access even if a session already exists. Session revocation immediately blocks manager database/API access and prevents token refresh; a previously issued JWT may remain cryptographically valid until its normal short expiry, but no longer grants manager access. Platform administrators are excluded from manager and client-member business policies. The client-message policies separately preserve linked client access while denying broad authenticated access. Client-member access in the phone app remains separate.
