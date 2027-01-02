This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

Run the development server:

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `src/app/page.tsx` (or `app/page.tsx`). The page auto-updates as you edit the file.

## Local production build

Use the project scripts to build and start the production app:

```bash
npm run build
npm start
```

Development and production builds use separate output directories. If you rebuild while `npm start` is running, the active server keeps its existing assets; restart it to serve the new build.

## Client mobile app and submission deadlines

The client app is in `client-app/` and uses Expo, Supabase Auth, Supabase Storage and Expo Push Notifications.

How it works:

1. A manager adds a client on the website with the client's email address.
2. The client installs the phone app and signs in with that same email. They confirm it with a one-time code sent to their inbox.
3. The database links the phone account to the client record.
4. The manager sets a submission deadline on the client's request. The client sees the due date and a live countdown in the phone app. If no document has been uploaded by the deadline, the client receives a push notification using their selected sound.
5. The client can choose a supported document (PDF, spreadsheet, Word document, or image) in the app and upload it to their linked workspace.
6. Uploaded files are stored in the private `client-documents` bucket, in one folder per client, and recorded in the `client_documents` table. Managers can browse and search these records in the website Documents library, filter by client or category, and create short share links that expire after seven days. Opening a link generates a fresh five-minute storage URL.
7. Clients and managers can exchange real-time messages in the website and client app.
8. Managers can still send an immediate **Nudge**. It is separate from the deadline and does not change it.
9. When a deadline push arrives, tapping it opens and highlights the matching client workspace and upload action.

Nudges send push notifications and can also send WhatsApp messages when the client opted in and WhatsApp credentials are configured. Deadline notifications are push-only and are skipped if the client has uploaded any document for that request. Do not put Supabase service-role keys in the website or the mobile app.

The deadline status becomes **Overdue** when the deadline passes without an upload. Any client upload counts as submission because requests do not yet have a structured checklist of required files.

### Backend setup

1. Open the Supabase Dashboard, go to **SQL Editor**, and apply the migrations you need, in chronological order. Apply each migration once. Existing projects should apply the latest migration if deadlines are not set up:

   1. `supabase/migrations/20261018000000_client_push_notifications.sql` creates client, membership, notification, and push-token records.
   2. `supabase/migrations/20261113000000_client_documents.sql` creates the document records and private storage bucket, access policies, and upload notifications.
   3. `supabase/migrations/20261114000000_documents_and_messages.sql` adds the document category default and creates real-time client messages and read tracking.
   4. `supabase/migrations/20261114000001_repair_client_message_read_columns.sql` ensures the message read-timestamp columns exist and refreshes the API schema cache.
   5. `supabase/migrations/20261114000002_ensure_client_message_columns.sql` ensures every column used by the Messages feature exists and refreshes the API schema cache.
   6. `supabase/migrations/20261114000003_client_messages_rls.sql` configures authenticated message read, send, and read-status update policies, scoped to each user's client relationships.
   7. `supabase/migrations/20261114000004_client_message_sender_role.sql` adds/backfills `sender_role`, permits authenticated inserts of that field, and ensures the role matches the sender's client relationship.
   8. `supabase/migrations/20261114000005_client_manager_created_index.sql` speeds up loading a manager's clients in newest-first order.
   9. `supabase/migrations/20261114000006_manage_own_client_messages.sql` allows managers to edit or delete only their own sent messages.
   10. `supabase/migrations/20261114000007_interactive_client_messages.sql` adds reply/forward references, message pins, and the scoped pinning function used by the Messages UI.
   11. `supabase/migrations/20261114000008_manager_edit_client_details.sql` grants managers permission to correct their clients' contact details and repairs the optional notification document reference.
   12. `supabase/migrations/20261206000000_client_reminders.sql` is a legacy scheduled-reminder migration.
   13. `supabase/migrations/20261207000000_scheduled_client_reminder_delivery.sql` adds the legacy reminder dispatcher. Existing projects that applied these migrations should run the deadline migration next.
   14. `supabase/migrations/20261208000000_client_submission_deadlines.sql` adds request deadlines and replaces any legacy reminder cron with a deadline notification dispatcher. For a fresh project, apply this after the client and document migrations; the legacy reminder migrations are not required.
   15. `supabase/migrations/20261209000000_client_deadline_push_reminders.sql` adds the optional 24-hour client deadline reminder.
   16. `supabase/migrations/20261210000000_complete_multitenant_messaging.sql` creates manager records and one conversation per client, backfills existing messages, and enforces manager/client membership isolation. Apply it after the existing client, membership, and messaging migrations and before deploying the matching website and mobile-app changes. Website and mobile message sends now require a successful Supabase insert response before they are shown as sent.
   17. `supabase/migrations/20261211000000_limit_pinned_messages.sql` enforces a maximum of three pinned messages per conversation. Apply it after the multi-tenant messaging migration.
   18. `supabase/migrations/20261211000001_replace_oldest_pinned_message.sql` adds the atomic operation used to confirm and replace the oldest pin when all three slots are occupied.
   19. `supabase/migrations/20261212000000_pinned_message_system_events.sql` adds durable conversation events and records them atomically with pin changes.
   20. `supabase/migrations/20261213000000_pin_only_system_events.sql` stops creating unpin events; the website displays only pin notifications.
   21. `supabase/migrations/20261214000000_manager_accountants.sql` adds the shared Manager/Accountant workspace, invitations, messages, files and in-app notifications.
   22. `supabase/migrations/20261215000000_secure_roles_memberships_and_subscriptions.sql` links subscriptions to Managers, supports multiple workspace memberships and applies the matching role/access policies.
   23. `supabase/migrations/20261216000000_accountant_push_notifications.sql` adds server-managed browser push subscriptions and reminder/update notification types.
   24. `supabase/migrations/20261227000000_secure_document_share_links.sql` creates the private table used for short-lived document share links.
   25. `supabase/migrations/20261228000000_seven_day_document_share_links.sql` sets new shared links to expire after seven days.
   26. `supabase/migrations/20261231000001_accountant_request_overdue_notifications.sql` adds scheduled Accountant overdue notifications.
   27. `supabase/migrations/20261231000002_accountant_overdue_web_push.sql` queues automatic Accountant overdue pushes and adds a retryable delivery claim.
   28. `supabase/migrations/20261231000003_accountant_push_onboarding_once.sql` persists the Accountant's first-time notification onboarding state.
   29. `supabase/migrations/20261231000004_workspace_push_enabled_preference.sql` persists Manager and Accountant push preferences, defaulting to enabled.
   30. `supabase/migrations/20270101000000_sync_accountant_request_notifications.sql` adds Accountant-request notification links and adds/backfills the required `workspace_push_subscriptions.role` column.
   31. `supabase/migrations/20270101000002_keep_workspace_chat_out_of_notifications.sql` keeps chat alerts out of the workflow-notification table.

   If the website reports that `public.clients` cannot be found, the migrations were run in a different Supabase project from the one configured in `.env.local`. Use the same project everywhere.

### Browser workspace push notifications

The website's browser push subscriptions are scoped to the shared Manager/Accountant workspace. Apply `supabase/migrations/20261216000000_accountant_push_notifications.sql` before enabling Push alerts; it creates the protected `workspace_push_subscriptions` table used by both workspace roles. Apply `supabase/migrations/20261231000003_accountant_push_onboarding_once.sql` to persist the Accountant's first-time notification onboarding state, then apply `supabase/migrations/20261231000004_workspace_push_enabled_preference.sql` to persist the Manager and Accountant default-on push preference and explicit opt-out. Apply `supabase/migrations/20270101000000_sync_accountant_request_notifications.sql` before deploying code that queries push subscription roles; it adds and backfills the required `role` column. Manager and Accountant deployments must also use the same `NEXT_PUBLIC_SUPABASE_URL`; set `NEXT_PUBLIC_APP_URL` to the canonical HTTPS website origin so Manager QR codes open the intended deployment. QR pairing encodes the Manager's workspace ID, and the join route rejects a code that resolves to a different workspace. Requests, uploads, workflow notifications, and chat lookups are scoped to that same workspace ID; Accountant chat access follows assigned document requests (with verified-email matching retained for legacy links). Chat pushes require the recipient's saved subscription and push permission, while chat messages remain outside the notification bell.

For local development, set `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `WEB_PUSH_VAPID_SUBJECT` in the root `.env.local`. Generate a VAPID key pair with `npx web-push generate-vapid-keys`; keep the private key server-only and do not commit `.env.local`. The server also accepts the legacy `WEB_PUSH_VAPID_PUBLIC_KEY` and `WEB_PUSH_VAPID_PRIVATE_KEY` names for existing local setups.

For Vercel, add those same three variables in **Project Settings → Environment Variables** for the environments where push should work. Set the public key before building because `NEXT_PUBLIC_` variables are inlined by Next.js; never expose `VAPID_PRIVATE_KEY` with a `NEXT_PUBLIC_` prefix. Keep the key pair stable so existing browser subscriptions continue to work.

Automatic Accountant overdue pushes use the same server sender and durable workspace notification rows. Set the Supabase Edge Function secret `COUNTADOCS_APP_URL` to the Vercel origin so the scheduled dispatcher can call the authenticated website endpoint; it uses the existing `SUPABASE_SERVICE_ROLE_KEY` for server-to-server authentication. For example:

```sh
supabase secrets set COUNTADOCS_APP_URL=https://your-project.vercel.app
```

The dispatcher retries temporary push failures with backoff. Notifications without a subscribed browser device remain in the in-app workspace inbox and are marked skipped for browser delivery.

2. Deploy the push functions with the Supabase CLI so the shared push helper is included:

   ```sh
   supabase functions deploy send-client-nudge
   supabase functions deploy send-client-deadline-notifications
   ```

   Supabase provides `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` to hosted Edge Functions automatically. Deadline delivery requires a `CLIENT_DEADLINE_CRON_SECRET` function secret and three named Vault secrets. Follow [Submission deadlines](./docs/client-deadlines.md) to configure the scheduler. Optionally set `NUDGE_TIMEZONE` (default `Africa/Algiers`) to control how a nudge due date is written in its notification.

3. Configure a verified sender and custom SMTP provider in the Supabase project's **Authentication → SMTP Settings**. Supabase's default email service is restricted and rate-limited, so it is not suitable for sending sign-in codes to all manager addresses. Check the provider's sending limits if delivery fails.
4. In **Authentication → Email Templates → Magic Link**, make sure the message contains `{{ .Token }}` so clients receive a code.
5. Document email sharing sends the original attachment using the server-configured sender. By default, it uses Gmail with server-only `GMAIL_USER` and `GMAIL_APP_PASSWORD`. To send through Zoho, set `DOCUMENT_EMAIL_PROVIDER=zoho`, `ZOHO_USER`, and `ZOHO_APP_PASSWORD` (or `ZOHO_PASS`); the default SMTP host is `smtp.zoho.com` and the default port is 465. Set `ZOHO_SMTP_HOST` if your Zoho account is in another region, or `ZOHO_SMTP_PORT=587` if required by your provider. Zoho SMTP access depends on your account and plan; use an app password if Zoho requires one. Keep all mail credentials server-side and never expose them to the browser or mobile app. Set `DOCUMENT_EMAIL_PROVIDER=gmail` to keep using Gmail. The provider selector describes the recipient's mail service; it does not change the sender. Document email sends start immediately; the share dialog closes while SMTP completes, and the Documents page reports success only after the sender's mail service accepts the message. Inbox placement depends on the recipient's provider, so check Spam/Junk if a message is missing.
6. Secure document links use randomly generated, unguessable short paths and expire after seven days. Set `NEXT_PUBLIC_APP_URL` to the canonical HTTPS website origin. On Vercel, the production project URL is used if this is unset; local development will not create share links unless a public URL is configured. Apply the shared-link migrations before using this feature. The shared-link table is accessed only by server routes and service-role credentials.

### Phone app setup

1. In `client-app/`, copy `.env.example` to `.env` and set the same Supabase project URL and publishable (anon) key that the website uses. These are public values. Never use the service-role key here.
2. Install and run:

   ```sh
   npm install
   npx expo start -c
   ```

   Expo Go is enough to test login, the countdown and uploads. Push notifications need the development build below.

3. For real push notifications with custom sounds, build a development app on a physical phone:

   ```sh
   npx eas-cli@latest init
   npx eas-cli@latest build --profile development --platform android
   ```

   Android needs Firebase (FCM) credentials: place `google-services.json` in the project root and upload the FCM key with `eas credentials`. iPhone needs an Apple developer account for APNs. Push notifications do not work in Expo Go on Android or on simulators.

   System notification permissions, Focus / Do Not Disturb and the phone's sound settings can still mute an alert.

### Notes

- The `client-app/` phone app supports document uploads and client-manager messaging. Keep using this folder for the Expo app.
- A nudge is reported as delivered only when a push notification was accepted. If the client has not signed in to the app, or has not enabled notifications, the manager sees a message explaining why.

### Not built yet

- A home-screen widget on the client's phone that shows the deadline countdown. It needs native code, so it works only in the development build.

## Learn More

- [Next.js Documentation](https://nextjs.org/docs)
- [Supabase Documentation](https://supabase.com/docs)
- [Expo Documentation](https://docs.expo.dev)

## Deploy on Vercel

The easiest way to deploy a Next.js app is the [Vercel Platform](https://vercel.com/new). See the [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for details.
