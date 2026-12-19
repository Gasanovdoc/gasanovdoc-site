"""IndexNow for the public site. Invoked under the existing release lock."""
from pathlib import Path
import json, re, secrets, sys, urllib.request, xml.etree.ElementTree as ET

HOST = "gasanovdoc.ru"
BASE = "https://" + HOST
ALLOWED = re.compile(r"/(?:(?:en|lechenie|pacientam|obo-mne)/(?:[a-z0-9-]+/)*|(?:politika-konfidencialnosti|soglasie-cookie|soglasie-na-obrabotku-dannyh)/)?")

def pages(root):
    urls = {}
    for item in ET.parse(root / "sitemap-index.xml").iterfind(".//{*}loc"):
        filename = item.text.removeprefix(BASE + "/")
        if not re.fullmatch(r"sitemap-[0-9]+\.xml", filename):
            raise ValueError("Unexpected sitemap")
        for entry in ET.parse(root / filename).iterfind(".//{*}loc"):
            url = entry.text
            path = url.removeprefix(BASE)
            if not url.startswith(BASE + "/") or not ALLOWED.fullmatch(path):
                raise ValueError("Out-of-scope URL")
            html = (root / path[1:] / "index.html").read_text(encoding="utf-8")
            # Ignore hashed CSS assets and scripts shared across pages.
            main = re.search(r"<main\b.*?</main>", html, re.S)
            if not main: raise ValueError("Missing main")
            urls[url] = re.findall(r'<title>.*?</title>|<meta name="description"[^>]+>', html) + [main[0]]
    if BASE + "/" not in urls: raise ValueError("Incomplete sitemap")
    return urls

def changes(old, new):
    a, b = pages(old), pages(new)
    return sorted(u for u in a.keys() | b.keys() if a.get(u) != b.get(u))

def prepare(store, target):
    keyfile = store / "indexnow-key"
    if not keyfile.exists():
        keyfile.write_text(secrets.token_hex(16))
    key = keyfile.read_text().strip()
    if not re.fullmatch("[a-f0-9]{32}", key): raise ValueError("Invalid key")
    (target / (key + ".txt")).write_text(key)
    return key

def send(root):
    old = root.resolve().parent / "previous"
    if not old.is_dir(): return
    urls = changes(old, root)
    print("IndexNow: changed public pages", len(urls))
    if not urls: return
    if len(urls) > 10000: raise ValueError("Batch too large")
    key = (root.resolve().parents[1] / "indexnow-key").read_text().strip()
    if not re.fullmatch("[a-f0-9]{32}", key): raise ValueError("Invalid key")
    location = BASE + "/" + key + ".txt"
    with urllib.request.urlopen(location, timeout=6) as response:
        if response.geturl() != location or response.read(128).decode().strip() != key:
            raise ValueError("Public verification file unavailable")
    body = dict(host=HOST, key=key, keyLocation=location, urlList=urls)
    req = urllib.request.Request("https://yandex.com/indexnow", data=json.dumps(body).encode(),
                                 headers={"Content-Type":"application/json; charset=utf-8"})
    with urllib.request.urlopen(req, timeout=10) as response:
        if response.status not in (200, 202): raise RuntimeError("Unexpected response")
        print("IndexNow: HTTP", response.status)

if __name__ == "__main__":
    try:
        if sys.argv[1] == "prepare": prepare(Path(sys.argv[2]), Path(sys.argv[3]))
        elif sys.argv[1] == "send": send(Path("dist"))
        elif sys.argv[1] == "diff": print(*changes(Path(sys.argv[2]), Path(sys.argv[3])), sep="\n")
        else: raise ValueError("Unknown command")
    except Exception as exc:
        print("IndexNow:", type(exc).__name__, getattr(exc, "code", ""), file=sys.stderr)
        sys.exit(1)
