# My assignments

Reads a Canvas calendar and turns it into two things:

- **A dashboard** with what's due today, this week and later: https://mdepo.github.io/assignments/
- **A 9 AM reminder** on your phone with what's due that day

It runs on GitHub for free. Your computer doesn't need to be on.

## Everyday use

- **Check things off** on the dashboard when you finish them. Canvas doesn't share what you've submitted, so this is your own list. Checkmarks stay on the device you made them on.
- **The reminder** lists everything due that day. It can't see your checkmarks.
- **Tap an assignment** for its details and a button that opens it in Canvas.
- **Pull down** to refresh.
- Anything due by 10 AM is announced the morning before, because that day's 9 AM reminder would be too late.
- When nothing is coming up, for example on winter break, there are no reminders. They start again on their own.

## Set up your phone

1. Install the free **ntfy** app ([iPhone](https://apps.apple.com/us/app/ntfy/id1625396347), [Android](https://play.google.com/store/apps/details?id=io.heckel.ntfy)).
2. Open the dashboard and follow the 3 steps in the yellow box. To see them again, open Settings there and tap **Set up or test a phone**.
3. Put the dashboard on your Home Screen: in Safari, tap **Share**, then **Add to Home Screen**. Open it from there each time, so your checkmarks stay together.

## New work isn't showing up

Canvas is checked about 4 times a day, and GitHub often runs late. To check right now:

1. Open [Actions > Canvas reminders](../../actions/workflows/daily.yml).
2. Tap **Run workflow**, then the green **Run workflow** button.
3. Wait a minute, then pull down on the dashboard.

## If Canvas stops answering

Your calendar link has probably changed.

1. In Canvas, open **Calendar**, then **Calendar Feed**, and copy the link.
2. On GitHub, open [Settings > Secrets and variables > Actions](../../settings/secrets/actions).
3. Next to `CANVAS_ICS_URL`, tap the pencil, paste the link and save.
4. Check Canvas right now with the steps above.

## Change the password

1. Open [Settings > Secrets and variables > Actions](../../settings/secrets/actions).
2. Next to `DASHBOARD_PASSWORD`, tap the pencil, type a new password and save.
3. Check Canvas right now with the steps above. The new password starts working about 2 minutes later.

Capital letters and spaces don't matter. Every change makes each device ask for the new password once. Until then, a device that was already signed in keeps showing its last list.

Anyone can download the encrypted list, so the password is what protects it. Use a long one, such as four random words.

## Change the reminder time

Edit `NOTIFY_HOUR` in [.github/workflows/daily.yml](.github/workflows/daily.yml). It takes an hour from 0 to 23, Eastern time.

## What is private

| | Who can see it |
|---|---|
| Your list on the dashboard | Only someone with the password. The saved file is encrypted. |
| Your reminders | Anyone who knows your ntfy channel name. It's random, and the dashboard shows it only to you. |
| Your checkmarks | Only the device you made them on. They're never sent anywhere. |
| Your Canvas link and password | Nobody. They're stored as GitHub secrets. |

Never put the Canvas link or the channel name in a file here. This repository is public.

## How it works

| File | What it does |
|---|---|
| `fetch_assignments.py` | Reads Canvas, hands the next 3 mornings' reminders to ntfy, saves the encrypted list |
| `.github/workflows/daily.yml` | Tells GitHub when to run it |
| `docs/` | The dashboard. The password is only used on your device. |
| `tests/` | Checks for the script. Run them with `python -m unittest discover tests` |

ntfy delivers each reminder at 9:00 AM sharp, however late GitHub runs. Each run replaces the reminders that are still waiting, so changes in Canvas get in.
