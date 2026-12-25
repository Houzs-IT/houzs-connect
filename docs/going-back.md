# Going back to the previous version

For when a change that was just released breaks something. Checked against `.github/workflows/deploy.yml` on 25 Dec 2026; not rehearsed.

**Going back does not undo a database change.** The older code then runs against the newer database. If it cannot work with it, do not go back: fix forward with a new change.

## 1. Put the previous version back (about a minute)

Needs access to the company's Cloudflare account. In **Workers & Pages**, open `houzs-connect`, then **Deployments**, find the last good version, `...`, **Rollback**. Then open chat.houzscentury.com, sign in, open a conversation and check that messages arrive.

The timer that starts reminders and campaigns is its own Worker, `houzs-connect-cron`. Leave it alone unless it is the part that broke.

## 2. Take the change out of `main`

The next merge releases everything on `main` again, the bad change included. Open the bad pull request on GitHub, press **Revert**, and merge the new pull request.

## 3. If Cloudflare's page cannot be used

On GitHub, open **Actions**, then **Deploy Houzs Connect**, open the last green run from before the bad change, and press **Re-run all jobs**. It runs the checks again, so it takes about ten minutes. GitHub allows this for 30 days after the first run.
