"""Build docs/demo/kolibri-demo.html: the real dashboard page with invented data, as one file.

Run after changing the dashboard: python docs/demo/build.py
"""
from pathlib import Path

HERE = Path(__file__).parent
page = (HERE.parents[1] / "src/kolibri/dashboard/index.html").read_text(encoding="utf-8")
data = (HERE / "data.json").read_text(encoding="utf-8").strip().replace("</", "<\\/")
api = f"<script>const DEMO = {data};\n{(HERE / 'demo.js').read_text(encoding='utf-8')}</script>\n"
note = '<div id="demo-note">Demo met verzonnen data. Er wordt niet gehandeld.</div>\n'
for old, new in (
    ("<title>KOLIBRI desk</title>", '<title>KOLIBRI demo</title>\n<meta name="claude:search" content="Demo van het '
     'KOLIBRI trading-dashboard met verzonnen data: live desk, markt, kwant en voortgang. Er wordt niet gehandeld.">'),
    ("<header>", note + api + "<header>"),
    ("</body>", (HERE / "demo.html").read_text(encoding="utf-8") + "</body>"),
):
    assert page.count(old) == 1, f"dashboard changed, cannot place: {old}"
    page = page.replace(old, new)
out = HERE / "kolibri-demo.html"
out.write_text(page, encoding="utf-8")
print(out, f"{out.stat().st_size / 1024:.0f} kB")
