# Shared base for diagram scripts. A diagram script starts with:
#
#   import sys, os
#   exec(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "svg_base.py")).read())
#   g = Svg(720, 400, "Title for screen readers", "One-paragraph description of the diagram.")
#   g.rect(16, 14, 300, 60, "cp"); g.text(32, 40, "label", "b"); g.line(316, 44, 380, 44)
#   g.write("my-diagram.svg")
#
# and is run as `python3 my_diagrams.py <out-dir>`. Copy this file next to the script, or exec it by
# its path in the skill. Canvas width is 720. Use only the CSS classes defined here: they carry the
# light and dark colours. Text does not wrap or clip, so measure it: 13px sans is about 6.6 px per
# character (bold 7.1), `m` 7.25, `s` 6.1, `xs` 5.4. Keep 10 px margins inside boxes and the canvas.
# Classes: box (plain), core (grey), cp (blue), cl (green), au (amber), warn, ok for rectangles;
# cpt, clt, aut for matching text; m mono, s small, xs smaller, b bold, mu muted; ln line, dash, life.
import html, sys, os
OUT = sys.argv[1]
SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"
MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace"
STYLE = f"""
.bg{{fill:#ffffff}}
text{{font-family:{SANS};font-size:13px;fill:#1a1a1a}}
.m{{font-family:{MONO};font-size:12px}}
.s{{font-size:12px}}
.xs{{font-size:10.5px}}
.b{{font-weight:600}}
.mu{{fill:#5b6472}}
.box{{fill:#ffffff;stroke:#cbd5e1;stroke-width:1}}
.core{{fill:#f3f4f6;stroke:#9ca3af;stroke-width:1}}
.cp{{fill:#eff6ff;stroke:#2563eb;stroke-width:1.5}}
.cpt{{fill:#1d4ed8}}
.cl{{fill:#f0fdf4;stroke:#16a34a;stroke-width:1.5}}
.clt{{fill:#15803d}}
.au{{fill:#fffbeb;stroke:#d97706;stroke-width:1.5}}
.aut{{fill:#b45309}}
.warn{{fill:#fef3c7;stroke:#d97706;stroke-width:1}}
.ok{{fill:#dcfce7;stroke:#16a34a;stroke-width:1}}
.ln{{stroke:#4b5563;stroke-width:1.5;fill:none}}
.dash{{stroke-dasharray:5 4}}
.life{{stroke:#9ca3af;stroke-width:1;stroke-dasharray:3 4}}
.ah{{fill:#4b5563}}
.num{{fill:#4b5563}}
.numt{{fill:#ffffff;font-size:11px;font-weight:600}}
@media (prefers-color-scheme: dark){{
.bg{{fill:#0f1115}}
text{{fill:#e5e7eb}}
.mu{{fill:#a3acb9}}
.box{{fill:#171a21;stroke:#3b4252}}
.core{{fill:#1b1f27;stroke:#6b7280}}
.cp{{fill:#111c33;stroke:#60a5fa}}
.cpt{{fill:#93c5fd}}
.cl{{fill:#0d2117;stroke:#4ade80}}
.clt{{fill:#86efac}}
.au{{fill:#2a1c08;stroke:#fbbf24}}
.aut{{fill:#fcd34d}}
.warn{{fill:#3a2a0a;stroke:#fbbf24}}
.ok{{fill:#0f2a1a;stroke:#4ade80}}
.ln{{stroke:#a3acb9}}
.life{{stroke:#6b7280}}
.ah{{fill:#a3acb9}}
.num{{fill:#a3acb9}}
.numt{{fill:#0f1115}}
}}
"""
DEFS = """<defs>
<marker id="a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="ah" d="M0 0L10 5L0 10z"/></marker>
</defs>"""

class Svg:
    def __init__(s, w, h, title, desc):
        s.w, s.h, s.title, s.desc, s.e = w, h, title, desc, []
    def rect(s, x, y, w, h, cls, rx=8):
        s.e.append(f'<rect class="{cls}" x="{x}" y="{y}" width="{w}" height="{h}" rx="{rx}"/>')
    def text(s, x, y, t, cls="", anchor="start"):
        a = "" if anchor == "start" else f' text-anchor="{anchor}"'
        c = f' class="{cls}"' if cls else ""
        s.e.append(f'<text x="{x}" y="{y}"{c}{a}>{html.escape(t)}</text>')
    def line(s, x1, y1, x2, y2, cls="ln", start=False, end=True):
        ms = ' marker-start="url(#a)"' if start else ""
        me = ' marker-end="url(#a)"' if end else ""
        s.e.append(f'<line class="{cls}" x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}"{ms}{me}/>')
    def num(s, x, y, n):
        s.e.append(f'<circle class="num" cx="{x}" cy="{y}" r="9"/>')
        s.text(x, y + 4, str(n), "numt", "middle")
    def write(s, name):
        body = "\n".join(s.e)
        doc = (f'<svg xmlns="http://www.w3.org/2000/svg" width="{s.w}" height="{s.h}" viewBox="0 0 {s.w} {s.h}" role="img" aria-labelledby="t d">\n'
               f'<title id="t">{html.escape(s.title)}</title>\n<desc id="d">{html.escape(s.desc)}</desc>\n'
               f'<style>{STYLE}</style>\n{DEFS}\n<rect class="bg" width="{s.w}" height="{s.h}"/>\n{body}\n</svg>\n')
        open(os.path.join(OUT, name), "w").write(doc)
