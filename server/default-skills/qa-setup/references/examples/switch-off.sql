-- Cuts a production copy off from live services. Runs right after the restore,
-- on the schema of the copy, before the migrations and before the app starts.
-- The tables are examples: use the project's own, and leave no live key behind.

-- Payments, e-signing, accounting, mail, SMS: whatever the app connects to.
UPDATE integrations SET enabled = FALSE, api_key = NULL, access_token = NULL, refresh_token = NULL;

-- Webhooks the app sends to customers.
UPDATE webhooks SET enabled = FALSE, url = 'http://127.0.0.1:9/switched-off';

-- Scheduled jobs, and work that was waiting when the copy was made.
UPDATE scheduled_jobs SET enabled = FALSE;
DELETE FROM job_queue WHERE status IN ('waiting', 'retrying');
