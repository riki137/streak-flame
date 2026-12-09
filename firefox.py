"""Print, as JSON, the most recently used Firefox profile that is logged in to duolingo.com:
its directory, its duolingo.com cookies and the time of its latest visit to duolingo.com/learn
(where Duolingo returns after every lesson).

Exits with NO_FIREFOX or NOT_LOGGED_IN (extension.js shows matching help) when there is nothing to read."""
import glob
import json
import os
import shutil
import sqlite3
import sys
import tempfile

NO_FIREFOX = 3
NOT_LOGGED_IN = 4

ROOTS = [
    '.mozilla/firefox',
    '.config/mozilla/firefox',
    'snap/firefox/common/.mozilla/firefox',
    '.var/app/org.mozilla.firefox/.mozilla/firefox',
]


def query(db, sql):
    # Firefox keeps its databases locked with recent writes in the WAL, so read a copy of both.
    # The runtime dir is private and RAM-backed, so the copies never hit the disk.
    with tempfile.TemporaryDirectory(dir=os.environ.get('XDG_RUNTIME_DIR')) as tmp:
        for ext in ('', '-wal'):
            if os.path.exists(db + ext):
                shutil.copy(db + ext, f'{tmp}/db{ext}')
        con = sqlite3.connect(f'{tmp}/db')
        try:
            return con.execute(sql).fetchall()
        finally:
            con.close()


def last_learn_visit(profile):
    try:
        return query(f'{profile}/places.sqlite',
                     "SELECT max(v.visit_date) FROM moz_historyvisits v JOIN moz_places p ON p.id = v.place_id"
                     " WHERE p.url LIKE 'https://www.duolingo.com/learn%'")[0][0]
    except sqlite3.Error:
        return None  # e.g. copied mid-checkpoint; the next check will catch it


home = os.path.expanduser('~')
dbs = [p for r in ROOTS for p in glob.glob(f'{home}/{r}/*/cookies.sqlite')]
for db in sorted(dbs, key=os.path.getmtime, reverse=True):
    cookies = dict(query(db, "SELECT name, value FROM moz_cookies"
                             " WHERE host IN ('.duolingo.com', 'www.duolingo.com') ORDER BY lastAccessed"))
    if cookies.get('jwt_token'):
        profile = os.path.dirname(db)
        print(json.dumps({'profile': profile, 'cookies': cookies, 'lastLearnVisit': last_learn_visit(profile)}))
        sys.exit()

sys.exit(NOT_LOGGED_IN if dbs else NO_FIREFOX)
