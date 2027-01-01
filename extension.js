import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');
Gio._promisify(Gio.File.prototype, 'load_contents_async');

// Same API client, field list and headers the duolingo.com web app uses.
const API = 'https://www.duolingo.com/2023-05-23';
const FIELDS = 'courses,currentCourseId,gems,hasPlus,streak,streakData{currentStreak,longestStreak,previousStreak},totalXp,username,xpGoal';
// A bare UA gets a 403 from the WAF; look like Firefox.
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0';
// Duolingo returns to /learn after every lesson, and Firefox then writes that URL into places.sqlite-wal.
const LEARN_URL = new TextEncoder().encode('duolingo.com/learn');

// GNOME disables extensions on screen lock and re-enables them on unlock. Module state survives that,
// so an unlock reuses the last result unless it is older than this.
const UNLOCK_REFRESH_MS = 60 * 60 * 1000;
const cache = {data: null, fetchedAt: 0, profile: null, lastLearnVisit: null};

// Exit codes of firefox.py.
const HELP = {
    3: 'Firefox not found.\nStreak Flame reads your Duolingo login from Firefox.\nInstall Firefox, log in at duolingo.com, then click Refresh.',
    4: 'Not logged in to Duolingo in Firefox.\nClick Open Duolingo, log in, then click Refresh.',
};
const FIREFOX_APPS = ['firefox.desktop', 'firefox_firefox.desktop', 'org.mozilla.firefox.desktop'];

const DIM = 115; // flame opacity, out of 255

const today = () => GLib.DateTime.new_now_local().format('%Y-%m-%d');

const fmt = n => (n ?? 0).toLocaleString();

function containsBytes(haystack, needle, from) {
    for (let i = haystack.indexOf(needle[0], from); i !== -1; i = haystack.indexOf(needle[0], i + 1)) {
        if (needle.every((b, j) => haystack[i + j] === b))
            return true;
    }
    return false;
}

export default class DuolingoStreakExtension extends Extension {
    enable() {
        this._cancellable = new Gio.Cancellable();
        this._session = new Soup.Session({user_agent: USER_AGENT, timeout: 30});

        this._button = new PanelMenu.Button(0.5, this.metadata.name);
        this._flame = new St.Icon({
            gicon: Gio.FileIcon.new(this.dir.get_child('flame-symbolic.svg')),
            style_class: 'system-status-icon',
        });
        this._label = new St.Label({text: '…', y_align: Clutter.ActorAlign.CENTER});
        const box = new St.BoxLayout({style_class: 'panel-status-indicators-box'});
        box.add_child(this._flame);
        box.add_child(this._label);
        this._button.add_child(box);

        this._info = new PopupMenu.PopupMenuItem('Loading…', {reactive: false});
        this._button.menu.addMenuItem(this._info);
        this._button.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._button.menu.addAction('Refresh', () => this._refresh());
        this._button.menu.addAction('Open Duolingo', () => this._openDuolingo());

        Main.panel.addToStatusArea(this.uuid, this._button);

        // No API polling: refresh on login, on unlock at most hourly (catches lessons done on the phone),
        // after a lesson in Firefox (see _watchHistory), on a new day and on demand.
        // The day check is local only; a one-minute tick also survives suspend, unlike a timeout until midnight.
        this._day = today();
        this._dayTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
            if (this._day !== today()) {
                this._day = today();
                this._refresh();
            }
            return GLib.SOURCE_CONTINUE;
        });

        if (cache.data?.day === today() && Date.now() - cache.fetchedAt < UNLOCK_REFRESH_MS) {
            this._render(cache.data);
            this._watchHistory(cache.profile);
        } else {
            this._refresh();
        }
    }

    disable() {
        GLib.source_remove(this._dayTimer);
        this._dayTimer = null;
        if (this._debounce)
            GLib.source_remove(this._debounce);
        this._debounce = null;
        if (this._monitor) {
            this._monitor.disconnect(this._monitorId);
            this._monitor.cancel();
        }
        this._monitor = null;
        this._wal = null;
        this._cancellable.cancel();
        this._cancellable = null;
        this._session.abort();
        this._session = null;
        this._button.destroy(); // also destroys the flame, the label and the menu items
        this._button = null;
        this._label = null;
        this._flame = null;
        this._info = null;
    }

    // force = false: only call the API if Firefox's history shows a new visit to /learn.
    async _refresh(force = true) {
        if (this._busy)
            return;
        this._busy = true;
        try {
            const firefox = await this._readFirefox();
            this._watchHistory(firefox.profile);
            const visit = firefox.lastLearnVisit;
            if (!force && (visit === null || visit === cache.lastLearnVisit))
                return;
            const data = await this._fetch(firefox.cookies);
            Object.assign(cache, {data, fetchedAt: Date.now(), profile: firefox.profile,
                lastLearnVisit: visit ?? cache.lastLearnVisit});
            this._render(data);
        } catch (e) {
            if (!this._button || e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                return;
            this._label.text = '?';
            this._flame.opacity = 255;
            this._info.label.text = String(e.message ?? e);
        } finally {
            this._busy = false;
        }
    }

    // Watch Firefox's history WAL locally. Only when newly written bytes mention duolingo.com/learn
    // does firefox.py confirm a new visit in places.sqlite, and only then is the API called.
    _watchHistory(profile) {
        if (this._monitor)
            return;
        this._wal = Gio.File.new_for_path(`${profile}/places.sqlite-wal`);
        this._walSize = this._wal.query_exists(null)
            ? this._wal.query_info('standard::size', 0, null).get_size() : 0;
        this._monitor = this._wal.monitor_file(Gio.FileMonitorFlags.NONE, null);
        this._monitorId = this._monitor.connect('changed', () => {
            // Firefox writes in bursts; check once, 2s after the first write.
            this._debounce ||= GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
                this._debounce = null;
                this._onHistoryWritten();
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    async _onHistoryWritten() {
        let bytes;
        try {
            [bytes] = await this._wal.load_contents_async(this._cancellable);
        } catch {
            return; // WAL removed on Firefox exit, or extension disabled
        }
        // The WAL is appended to, and starts over after a checkpoint.
        const from = bytes.length > this._walSize ? this._walSize : 0;
        this._walSize = bytes.length;
        if (containsBytes(bytes, LEARN_URL, from))
            this._refresh(false);
    }

    async _fetch(cookies) {
        const jwt = cookies.jwt_token;
        const payload = jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        const userId = JSON.parse(new TextDecoder().decode(
            GLib.base64_decode(payload.padEnd(Math.ceil(payload.length / 4) * 4, '=')))).sub;

        const headers = {
            'Accept': 'application/json; charset=UTF-8',
            'Authorization': `Bearer ${jwt}`,
            'Cookie': Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; '),
            'X-Amzn-Trace-Id': `User=${userId}`,
        };
        const day = today();
        const [user, xp] = await Promise.all([
            this._get(`${API}/users/${userId}?fields=${encodeURIComponent(FIELDS)}`, headers),
            this._get(`${API}/users/${userId}/xp_summaries?startDate=${day}`, headers),
        ]);
        // Summary dates are the day's midnight in UTC.
        const todaySummary = xp.summaries?.find(s =>
            GLib.DateTime.new_from_unix_utc(s.date).format('%Y-%m-%d') === day);
        return {user, day, todayXp: todaySummary?.gainedXp ?? 0};
    }

    async _readFirefox() {
        let proc;
        try {
            proc = Gio.Subprocess.new(['python3', '-I', `${this.path}/firefox.py`],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch {
            throw new Error('Python 3 not found.\nStreak Flame needs it to read Firefox\'s cookies.\nInstall python3, then click Refresh.');
        }
        const [out, err] = await proc.communicate_utf8_async(null, this._cancellable);
        if (!proc.get_successful())
            throw new Error(HELP[proc.get_exit_status()] ?? (err.trim() || 'Could not read Firefox profile'));
        return JSON.parse(out);
    }

    // The login has to happen in Firefox, so prefer it over the default browser.
    _openDuolingo() {
        const url = 'https://www.duolingo.com/learn';
        const firefox = FIREFOX_APPS.map(id => Gio.DesktopAppInfo.new(id)).find(Boolean);
        if (firefox)
            firefox.launch_uris([url], null);
        else
            Gio.AppInfo.launch_default_for_uri(url, null);
    }

    async _get(url, headers) {
        const msg = Soup.Message.new('GET', url);
        for (const [k, v] of Object.entries(headers))
            msg.request_headers.append(k, v);
        const bytes = await this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, this._cancellable);
        if (msg.status_code === 401 || msg.status_code === 403)
            throw new Error(`Duolingo rejected the login (HTTP ${msg.status_code}).\nClick Open Duolingo, log in again, then click Refresh.`);
        if (msg.status_code !== 200)
            throw new Error(`Duolingo API: HTTP ${msg.status_code}`);
        return JSON.parse(new TextDecoder().decode(bytes.get_data()));
    }

    _render({user, day, todayXp}) {
        if (!this._button)
            return;
        const current = user.streakData?.currentStreak;
        const extended = current?.lastExtendedDate === day;
        const course = user.courses?.find(c => c.id === user.currentCourseId);

        this._label.text = `${user.streak}`;
        // Dim until today's lesson is done.
        this._flame.opacity = extended ? 255 : DIM;
        this._info.label.text = [
            `${user.username}${user.hasPlus ? ' · Super' : ''}`,
            `Streak: ${fmt(user.streak)} days · ${extended ? 'extended today ✓' : 'not extended today yet'}`,
            `Today: ${fmt(todayXp)} / ${fmt(user.xpGoal)} XP`,
            `Longest streak: ${fmt(user.streakData?.longestStreak?.length)} days`,
            course ? `Course: ${course.title} (${fmt(course.xp)} XP)` : null,
            `Total XP: ${fmt(user.totalXp)} · Gems: ${fmt(user.gems)}`,
            `Updated ${GLib.DateTime.new_from_unix_local(Math.floor(cache.fetchedAt / 1000)).format('%H:%M')}`,
        ].filter(Boolean).join('\n');
    }
}
