# 🔥 streak-flame

Duolingo GNOME extension. Shows your streak in the top bar, using the Duolingo login you already have in Firefox.

![screenshot](screenshot.png)

The flame is dim until you extend today's streak. Click it for today's XP, longest streak, current course, total XP and gems.

## How it works

1. `firefox.py` copies `cookies.sqlite` from your most recently used Firefox profile (regular, snap or flatpak) into `$XDG_RUNTIME_DIR` and reads the `jwt_token` cookie. Nothing is sent anywhere except duolingo.com.
2. The extension calls the same endpoints with the same headers as the duolingo.com web app (`/2023-05-23/users/{id}` and `/xp_summaries`).
3. There is no polling. It refreshes on login, on screen unlock (at most once per hour, so lessons done on your phone show up), at midnight, from the Refresh menu item, and about 2 seconds after you finish a lesson in Firefox. That last one works by watching Firefox's history for a new visit to `duolingo.com/learn`, which is where Duolingo sends you after every lesson.

## Install

Needs GNOME Shell 45 to 51, Python 3 and Firefox logged in to duolingo.com.

```sh
git clone https://github.com/riki137/streak-flame.git
cd streak-flame
gnome-extensions pack --force --extra-source=firefox.py --extra-source=flame-symbolic.svg
gnome-extensions install --force streak-flame@riki137.github.com.shell-extension.zip
gnome-extensions enable streak-flame@riki137.github.com
```

On Wayland, log out and back in after installing. If Firefox, the Duolingo login or Python is missing, the menu says what to do.

## Contributing

Yes, please. I only use Firefox on Ubuntu, so that's all it's tested on. Chrome or other browsers, other distros, older GNOME versions, whatever you're missing: open a PR or an issue.

## Disclaimer

Not affiliated with or endorsed by Duolingo. Duolingo is a trademark of Duolingo, Inc. This uses an undocumented API that can change or break any day.

## License

MIT
