# Canvas Assignment Reminders (Lynn University)

Every day at 9 AM Eastern, this:
1. Reads your Canvas calendar feed
2. Sends a push notification to your phone listing assignments **due today**
3. Updates a password-protected dashboard website showing today and the next 2 weeks

Everything runs free on GitHub. Your computer doesn't need to be on.

---

## Setup (about 15 minutes)

### Step 1: Get your Canvas calendar feed link
1. Log in to Canvas and click **Calendar** in the left sidebar.
2. At the bottom right, click **Calendar Feed**.
3. Copy the link. Treat it like a password, because anyone with it can see your calendar.

### Step 2: Install ntfy on your phone
1. Install **ntfy** from the App Store or Google Play.
2. Tap **+** (Subscribe to topic) and enter your topic name: `lynn-hw-94e0f408eebd`
   (Any hard-to-guess name works, because anyone who knows the topic name can read it.)
3. Allow notifications when asked.

### Step 3: Create the GitHub repository
1. Sign up or log in at github.com.
2. Click **+ → New repository**. Name it `assignments`, choose **Public** (free GitHub Pages needs a public repo; your data is encrypted), and click **Create repository**.
3. On the new repo page, click **uploading an existing file**.
4. Drag in **everything inside this folder**, including the hidden `.github` folder.
   On a Mac, press **Cmd + Shift + .** in Finder to show hidden files.
5. Click **Commit changes**.
6. Check that `.github/workflows/daily.yml` appears in the repo. If it's missing, click **Add file → Create new file**, name it `.github/workflows/daily.yml`, paste in that file's contents, and commit.

### Step 4: Add your secrets
In the repo, go to **Settings → Secrets and variables → Actions → New repository secret** and add these 3:

| Name | Value |
|---|---|
| `CANVAS_ICS_URL` | the Calendar Feed link from Step 1 |
| `NTFY_TOPIC` | `lynn-hw-94e0f408eebd` |
| `DASHBOARD_PASSWORD` | a password you make up for the website |

### Step 5: Turn on the website
**Settings → Pages →** Source: **Deploy from a branch**, Branch: **main**, Folder: **/docs**, then **Save**.
Your dashboard will be at `https://YOUR-GITHUB-USERNAME.github.io/assignments/`

### Step 6: Test it
**Actions** tab → **Canvas reminders** → **Run workflow** → **Run workflow**.
Within about a minute your phone should get a notification. After 1–2 minutes the dashboard will load. Open it and enter your password.

Tip: on your phone, open the dashboard in Safari and choose **Share → Add to Home Screen** to make it work like an app.

---

## Good to know
- **The feed doesn't know what you've submitted.** Canvas's calendar feed has due dates but not submission status. Use the checkboxes on the dashboard to mark items done (they're saved on that device).
- **GitHub's timer can run late,** sometimes 5–30 minutes past 9:00 on busy days.
- **If you don't touch the repo for 60 days,** GitHub may pause the schedule. If that happens, re-enable it from the Actions tab.
- **To change the time,** edit `NOTIFY_HOUR` (default `9`) and the `cron` lines in `.github/workflows/daily.yml`.
