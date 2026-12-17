"""Records site/assets/live-demo.mp4 and its poster.

The recording drives the real live demo page (site/live.html) in a browser. The API is not reachable
from where this is usually run, so its answers are stood in for by a small local rule that behaves
like the real one: five requests per visitor per minute, then deny with a retry time.

Needs: python3 with playwright and chromium, ffmpeg. Run from the repository root:
  python3 scripts/demo-video/record.py
"""
import http.server, json, os, shutil, subprocess, tempfile, threading, functools
from playwright.sync_api import sync_playwright

ROOT = os.getcwd()
SITE = os.path.join(ROOT, "site")
BOARD = os.path.join(ROOT, "scripts", "demo-video")
OUT = os.path.join(SITE, "assets")


def serve(directory):
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=directory)
    handler.log_message = lambda *a, **k: None
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, srv.server_address[1]


CAPTION_JS = """
(() => {
  const box = document.createElement('div');
  box.id = '__cap';
  box.style.cssText = 'position:fixed;left:50%;top:18px;transform:translateX(-50%);width:max-content;max-width:1100px;'
    + 'background:rgba(13,20,36,.94);color:#fff;font:600 27px/1.35 system-ui,sans-serif;'
    + 'padding:16px 28px;border-radius:16px;z-index:99999;text-align:center;box-shadow:0 10px 30px rgba(0,0,0,.3);'
    + 'transition:opacity .3s;opacity:0;pointer-events:none';
  const cur = document.createElement('div');
  cur.id = '__cur';
  cur.style.cssText = 'position:fixed;width:30px;height:30px;border-radius:50%;border:4px solid #2563ff;'
    + 'background:rgba(37,99,255,.25);z-index:99999;pointer-events:none;left:-60px;top:-60px;'
    + 'transform:translate(-50%,-50%)';
  const add = () => { document.body.append(box, cur); };
  if (document.body) add(); else addEventListener('DOMContentLoaded', add);
  addEventListener('mousemove', (e) => { cur.style.left = e.clientX + 'px'; cur.style.top = e.clientY + 'px'; });
  window.__cap = (t) => { box.textContent = t; box.style.opacity = t ? 1 : 0; };
})();
"""


def main():
    site_srv, site_port = serve(SITE)
    board_srv, board_port = serve(BOARD)
    seen = {}

    def api(route):
        req = route.request
        cors = {
            "access-control-allow-origin": "*",
            "access-control-allow-headers": "authorization, content-type",
            "access-control-allow-methods": "POST, OPTIONS",
        }
        if req.method == "OPTIONS":
            return route.fulfill(status=204, headers=cors)
        who = json.loads(req.post_data)["subject"]["value"]
        n = seen[who] = seen.get(who, 0) + 1
        if n <= 5:
            body = dict(decision="allow", reason="ok", limit=5, remaining=5 - n, resetMs=41000,
                        retryAfterMs=0, violations=0, banUntilMs=0, quotaUsed=0)
        else:
            body = dict(decision="deny", reason="rate_limited", limit=5, remaining=0, resetMs=41000,
                        retryAfterMs=41000, violations=1, banUntilMs=0, quotaUsed=0)
        route.fulfill(status=200, headers={**cors, "content-type": "application/json"}, body=json.dumps(body))

    tmp = tempfile.mkdtemp()
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(
            viewport={"width": 1280, "height": 720},
            record_video_dir=tmp,
            record_video_size={"width": 1280, "height": 720},
            color_scheme="light",
        )
        ctx.route("**/v1/check", api)
        ctx.add_init_script(CAPTION_JS)
        page = ctx.new_page()
        board = f"http://127.0.0.1:{board_port}/storyboard.html"

        def scene(name):
            page.goto(board + "#" + name)
            page.reload()
            page.wait_for_function("window.__done === true", timeout=60000)

        scene("intro")

        page.goto(f"http://127.0.0.1:{site_port}/live.html")
        # Recording only: hide the page furniture around the demo card and enlarge it, so the card fills the frame.
        page.add_style_tag(content=(
            "html{scroll-behavior:auto}.nav,.vid,.nextwrap,.totop,footer,.side,.wake{display:none!important}"
            ".demo{display:block!important}.demo .card{max-width:1000px}.wrap{max-width:1120px}"
            "body{zoom:1.2}"))
        page.evaluate("window.scrollTo(0, 0)")
        page.wait_for_timeout(600)

        def cap(t, ms):
            page.evaluate("t => window.__cap(t)", t)
            page.wait_for_timeout(ms)

        def glide(sel):
            box = page.locator(sel).bounding_box()
            page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2, steps=28)

        def focus_card():
            page.evaluate("window.scrollTo(0, document.querySelector('.demo').getBoundingClientRect().top + window.scrollY - 118)")

        cap("This is the real page. The rule: 5 login requests per minute per visitor.", 3000)
        focus_card()
        page.wait_for_timeout(500)
        glide("#send1")
        cap("Press the button: one real request goes to the API.", 1800)
        page.click("#send1")
        page.wait_for_timeout(700)
        page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
        cap("Allowed. 4 of the 5 are left.", 2300)
        page.click("#send1")
        page.wait_for_timeout(700)
        cap("Allowed again. 3 left.", 1600)
        glide("#send6")
        cap("Now send 6 more, back to back, like a bot would.", 2200)
        page.click("#send6")
        page.wait_for_timeout(2300)
        page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
        cap("The 5 allowed requests are used up, so the rest are blocked.", 3200)
        cap("A blocked row says how long to wait: retry in 41 s.", 3400)
        page.evaluate("window.__cap('')")
        

        scene("app")
        scene("outro")
        ctx.close()
        video = page.video.path()
        browser.close()

    mp4 = os.path.join(OUT, "live-demo.mp4")
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", video, "-vf", "fps=30,format=yuv420p",
                    "-c:v", "libx264", "-crf", "27", "-preset", "slow", "-movflags", "+faststart", "-an", mp4], check=True)
    # The poster is one frame of the finished video (second POSTER_AT, default: the blocked requests).
    at = os.environ.get("POSTER_AT", "24")
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-ss", at, "-i", mp4, "-frames:v", "1",
                    "-q:v", "4", os.path.join(OUT, "live-demo-poster.jpg")], check=True)
    shutil.rmtree(tmp, ignore_errors=True)
    print("wrote", mp4)


main()
