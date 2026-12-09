# Manager authentication and access

## Initial setup

1. Apply the migrations in dependency order, only after reviewing and approving them:
   - `supabase/migrations/20261203000003_verified_workspace_subscriptions.sql`
   - `supabase/migrations/20261204000000_link_verified_checkouts_after_signin.sql`
   - `supabase/migrations/20261204000001_manager_email_allowlist.sql`
   - `supabase/migrations/20261204000002_remove_manager_session_expiry.sql`
   - `supabase/migrations/20261205000001_allow_verified_email_workspace_signup.sql`
   These migrations add subscription-claim schema and manager authorization without deleting or rewriting business rows. The manager-email migration is tailored to the hosted database's integer client IDs; do not rerun older baseline migrations against the hosted database without checking its actual schema.
2. Set `SUPABASE_SERVICE_ROLE_KEY` and `COUNTADOCS_BOOTSTRAP_ADMIN_EMAIL` as server-only website environment variables. Never expose them with a `NEXT_PUBLIC_` prefix or in the phone app.
3. Sign in once using the bootstrap email. If no platform administrator exists, its first code request adds that address as the initial platform administrator. This still works even if manager accounts have already signed up. Remove `COUNTADOCS_BOOTSTRAP_ADMIN_EMAIL` after this bootstrap.
4. The platform administrator signs in at the website and is routed to `/admin`, where they can review manager accounts and revoke sessions. Platform administrators are not managers and cannot access manager business data. Managers sign in at `/` and retain the existing dashboard and business operations.
5. Any verified email can create a manager account. Each manager's records remain isolated by their Supabase user ID; platform administrator privileges remain separately configured.
6. In Supabase **Authentication → Hooks → Custom Access Token Hook**, enable `public.restrict_manager_email_access`. The hook marks verified email sign-ins as manager sessions and prevents removed or revoked accounts from refreshing an existing session. Platform administrators remain separately configured; password authentication for client accounts remains separate.

The first administrator is provisioned from the server environment. The manager email table is now an account/session registry, not a sign-up allowlist; manager email addresses are not stored in source code.

## Email codes

In the hosted Supabase project, set **Authentication → Sign In / Providers → Email → Email OTP expiration** to **600 seconds**. Supabase consumes email OTPs when successfully verified, so each code is single-use; requesting another code replaces the previous one. The website waits for a code request to finish and shows a 60-second resend cooldown. Always enter the newest code from your inbox. The website verifies codes server-side and only accepts six digits.

For local Supabase CLI projects, `supabase/config.toml` sets a six-digit OTP with a 600-second expiry. Hosted projects also need both the **Magic Link or OTP** and **Confirm Sign Up** email templates to include `{{ .Token }}` so existing and newly created users receive a code.

## Trusted devices

Each new manager sign-in requires the six-digit email code, including on a new device. After verification, the server records that Supabase session in a persistent, HttpOnly cookie and refreshes it through Supabase as needed. Apply `20261204000002_remove_manager_session_expiry.sql` so the manager session registry has no fixed expiry; the server and access-token hook still reject revoked sessions. Existing browser sessions from the previous local-storage flow are migrated into the cookie after server-side validation on page reload.

Managers can sign out at any time from Settings. The platform administrator can revoke a manager's active sessions from `/admin`; the manager must verify a new email code to sign in again. This manager-only session policy does not change client-member session durations.

The manager session registry is added by `20261204000001_manager_email_allowlist.sql`. Apply that migration, `20261204000002_remove_manager_session_expiry.sql`, and `20261205000001_allow_verified_email_workspace_signup.sql` before deploying the matching application code. Existing manager sessions are not backfilled into the registry, so managers with sessions from before the registry rollout will need to verify their email once after the migration.

## Access enforcement

The request-code endpoint accepts any valid email, and successful code verification creates its manager account record and registers the session. The access-token hook and manager-specific database policies check that record and session. Removing an account or revoking its sessions blocks current manager access, but the email can sign up again by verifying a new code. Platform administrator privileges remain separately restricted. Manager data policies scope client records, documents, messages, and workspace codes to the manager's own user ID. Client-member access in the phone app remains separate.
