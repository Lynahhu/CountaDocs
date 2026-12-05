# Client submission deadlines

Managers can set one due date and time on a client's document request. The client app shows the deadline and a live countdown. If the deadline passes and the client has not uploaded any document, the request becomes **Overdue** and the client receives a push notification. Any client upload counts as submission because requests do not currently define a structured checklist of required files. Immediate Nudges remain a separate feature.

## Supabase setup

Apply `supabase/migrations/20261018000000_client_push_notifications.sql` and `supabase/migrations/20261113000000_client_documents.sql` first, then apply `supabase/migrations/20261208000000_client_submission_deadlines.sql`. If the older scheduled-reminder migrations were already applied, the deadline migration unschedules their dispatcher.

If the deadline migration is missing, the manager app still loads existing client records but disables deadline data until the migration is applied. This migration adds deadline fields and does not delete client records.

Deploy the push functions:

```sh
supabase functions deploy send-client-nudge
supabase functions deploy send-client-deadline-notifications
```

Set a long random cron secret for the Edge Function:

```sh
supabase secrets set CLIENT_DEADLINE_CRON_SECRET=<long-random-value>
```

In the Supabase SQL Editor, store the project URL, its server-only secret/service-role API key, and the same cron secret in Vault. Never commit real values or expose the server-only API key to either app.

```sql
select vault.create_secret('https://<project-ref>.supabase.co', 'client_deadline_project_url');
select vault.create_secret('<server-only-secret-or-service-role-key>', 'client_deadline_api_secret');
select vault.create_secret('<same-long-random-value>', 'client_deadline_cron_secret');
```

The migration schedules the dispatcher every minute. The notification is skipped if the client has uploaded a document by the time the dispatcher checks the deadline. Temporary push-service failures are retried; delivery failures are visible in the manager dashboard.

## Phone app setup

Use the Expo development or production build on a physical Android or iOS phone; remote push notifications do not work in Expo Go on Android. Configure the EAS project ID and platform push credentials before building, and install the updated app so deadlines, countdowns, and notification taps are available.

A successful push ticket means Expo accepted the notification; the phone operating system may still suppress it due to permission, focus, or device settings. The client must have the app installed, sign in with the email linked to the client record, and allow push notifications.
