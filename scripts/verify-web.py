"""Drive the GeoHarness web app through Chrome DevTools: register, then screenshot.

Usage: python scripts/verify-web.py <url> <out.png> [user] [password]
"""

from __future__ import annotations

import base64
import json
import subprocess
import sys
import time
import urllib.request

import websocket

CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"


class Cdp:
    def __init__(self, port: int = 9222) -> None:
        for _ in range(50):
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=1) as r:
                    info = json.load(r)
                break
            except Exception:
                time.sleep(0.2)
        else:
            raise SystemExit("chrome did not open a debugging port")
        self.ws = websocket.create_connection(info["webSocketDebuggerUrl"], timeout=30)
        self.id = 0

    def send(self, method: str, **params):
        self.id += 1
        self.ws.send(json.dumps({"id": self.id, "method": method, "params": params}))
        while True:
            message = json.loads(self.ws.recv())
            if message.get("id") == self.id:
                if "error" in message:
                    raise RuntimeError(f"{method}: {message['error']}")
                return message.get("result", {})

    def eval(self, expression: str):
        result = self.send(
            "Runtime.evaluate", expression=expression, awaitPromise=True, returnByValue=True
        )
        return result.get("result", {}).get("value")

    def open(self, url: str):
        target = self.send("Target.createTarget", url=url)["targetId"]
        session = self.send("Target.attachToTarget", targetId=target, flatten=True)["sessionId"]
        return target, session

    def page(self, session: str, method: str, **params):
        self.id += 1
        self.ws.send(
            json.dumps({"id": self.id, "method": method, "params": params, "sessionId": session})
        )
        while True:
            message = json.loads(self.ws.recv())
            if message.get("id") == self.id:
                if "error" in message:
                    raise RuntimeError(f"{method}: {message['error']}")
                return message.get("result", {})

    def page_eval(self, session: str, expression: str):
        result = self.page(
            session,
            "Runtime.evaluate",
            expression=expression,
            awaitPromise=True,
            returnByValue=True,
        )
        return result.get("result", {}).get("value")


FILL = """
(async () => {
  const setValue = (el, value) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const inputs = [...document.querySelectorAll('input')];
  const user = inputs.find((i) => (i.type || 'text') === 'text' || i.name === 'name' || i.id.includes('name'));
  const pass = inputs.find((i) => i.type === 'password');
  if (!user || !pass) return 'no-form';
  setValue(user, %s);
  setValue(pass, %s);
  const button = [...document.querySelectorAll('button')].find((b) => /创建|注册|Create|Register|Sign/i.test(b.textContent || ''));
  if (!button) return 'no-button';
  button.click();
  return 'submitted';
})()
"""


def main() -> int:
    url = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8188/"
    out = sys.argv[2] if len(sys.argv) > 2 else "/tmp/geoharness.png"
    user = sys.argv[3] if len(sys.argv) > 3 else "ann"
    password = sys.argv[4] if len(sys.argv) > 4 else "correct horse"

    profile = f"/tmp/chrome-verify-{int(time.time())}"
    chrome = subprocess.Popen(
        [CHROME, "--headless=new", "--disable-gpu", "--no-first-run", "--window-size=1440,900",
         f"--user-data-dir={profile}", "--remote-debugging-port=9222", "about:blank"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        cdp = Cdp()
        _, session = cdp.open("about:blank")
        cdp.page(session, "Page.enable")
        cdp.page(session, "Runtime.enable")
        cdp.page(session, "Page.navigate", url=url)
        # The SPA renders after /auth/me resolves; wait for the form, not for a timer.
        for _ in range(40):
            if (cdp.page_eval(session, "document.querySelectorAll('input').length") or 0) >= 2:
                break
            time.sleep(0.25)
        time.sleep(0.5)
        before = cdp.page_eval(session, "document.body.innerText.slice(0, 200)")
        print("before:", (before or "").replace("\n", " ")[:160])

        form = cdp.page_eval(session, FILL % (json.dumps(user), json.dumps(password)))
        print("form:", form)
        time.sleep(3)

        # Navigate to the data catalogue, which is what the seed is for.
        cdp.page_eval(session, "location.hash = '#/datasets'")
        time.sleep(3)
        after = cdp.page_eval(session, "document.body.innerText.slice(0, 400)")
        print("after :", (after or "").replace("\n", " ")[:300])
        print("cards rendered:", cdp.page_eval(
            session,
            "document.querySelectorAll('[class*=card], article, li').length",
        ))

        shot = cdp.page(session, "Page.captureScreenshot", format="png")
        with open(out, "wb") as fh:
            fh.write(base64.b64decode(shot["data"]))
        print("screenshot:", out)
        return 0
    finally:
        chrome.terminate()


if __name__ == "__main__":
    sys.exit(main())