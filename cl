#!/usr/bin/env python3
"""cl - CLI for your Render browser.
Setup:  export BROWSER_URL=https://your-app.onrender.com  BROWSER_KEY=your-secret
Usage:
  cl goto https://example.com
  cl elements                 # list clickable things with ids
  cl click 5                  # click by id
  cl click --text "Sign in"   # click by visible text
  cl click --xy 400 300
  cl type 3 "hello" [--enter]
  cl press Enter
  cl scroll [dy]
  cl back
  cl text                     # page text
  cl shot [file.png] [--full] # screenshot -> file (default shot.png)
  cl cf                       # am I on a challenge page?
  cl solve                    # retry clearing the challenge
  cl token                    # read a turnstile token, if present
"""
import sys, os, json, urllib.request

URL = os.environ.get("BROWSER_URL", "").rstrip("/")
KEY = os.environ.get("BROWSER_KEY", "")
if not URL or not KEY:
    sys.exit("Set BROWSER_URL and BROWSER_KEY")

def call(method, path, body=None, raw=False):
    req = urllib.request.Request(
        URL + path, method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Authorization": f"Bearer {KEY}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            data = r.read()
            return data if raw else json.loads(data)
    except urllib.error.HTTPError as e:
        sys.exit(f"Error {e.code}: {e.read().decode()}")

a = sys.argv[1:]
if not a: sys.exit(__doc__)
c = a[0]
out = None
if c == "goto":      out = call("POST", "/goto", {"url": a[1]})
elif c == "elements":out = call("GET", "/elements")
elif c == "cf":      out = call("GET", "/cf")
elif c == "solve":   out = call("POST", "/solve", {})
elif c == "token":   out = call("GET", "/token")
elif c == "click":
    if a[1] == "--text":  out = call("POST", "/click", {"text": a[2]})
    elif a[1] == "--xy":  out = call("POST", "/click", {"x": int(a[2]), "y": int(a[3])})
    elif a[1].isdigit():  out = call("POST", "/click", {"id": int(a[1])})
    else:                 out = call("POST", "/click", {"selector": a[1]})
elif c == "type":
    tgt = {"id": int(a[1])} if a[1].isdigit() else {"selector": a[1]}
    out = call("POST", "/type", {**tgt, "text": a[2], "submit": "--enter" in a})
elif c == "press":   out = call("POST", "/press", {"key": a[1]})
elif c == "scroll":  out = call("POST", "/scroll", {"dy": int(a[1]) if len(a) > 1 else 600})
elif c == "back":    out = call("POST", "/back", {})
elif c == "text":    out = call("GET", "/text")
elif c == "shot":
    files = [x for x in a[1:] if not x.startswith("--")]
    f = files[0] if files else "shot.png"
    open(f, "wb").write(call("GET", "/screenshot" + ("?full=1" if "--full" in a else ""), raw=True))
    out = {"saved": f}
else: sys.exit(__doc__)
print(json.dumps(out, indent=2, ensure_ascii=False))
