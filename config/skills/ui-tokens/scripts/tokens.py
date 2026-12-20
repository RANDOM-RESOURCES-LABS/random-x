#!/usr/bin/env python3
"""Generate a complete, contrast-checked design token set (CSS custom properties) from a few choices.

The model picks the direction (hue, neutral tint, density, radius, type); this script does the colour maths so every
text/surface pair meets WCAG AA in light and dark themes. No dependencies (standard library only).

Examples:
  tokens.py --hue 32 --out src/styles/tokens.css --preview .design-shots/tokens.html
  tokens.py --hue 250 --neutral-chroma 0.01 --density compact --radius sharp --scale 1.2 --tailwind
  tokens.py --hue 145 --accent-chroma 0.12 --json
Run with --help for every option. Exit code 1 if a required contrast pair cannot be met.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from dataclasses import dataclass

STEPS = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950]
# Lightness per step (OKLCH L) and how much of the peak chroma each step carries (less near white and black).
LIGHTNESS = [0.985, 0.962, 0.922, 0.868, 0.790, 0.700, 0.610, 0.520, 0.435, 0.355, 0.270]
CHROMA_CURVE = [0.10, 0.22, 0.42, 0.66, 0.88, 1.00, 0.96, 0.86, 0.74, 0.62, 0.50]
STATUS_HUES = {"success": 150.0, "warning": 75.0, "danger": 27.0, "info": 245.0}


# ---------- colour maths (OKLCH -> sRGB, gamut mapping, WCAG contrast) ----------
def oklch_to_linear_rgb(L: float, C: float, h: float) -> tuple[float, float, float]:
    a = C * math.cos(math.radians(h))
    b = C * math.sin(math.radians(h))
    l_ = L + 0.3963377774 * a + 0.2158037573 * b
    m_ = L - 0.1055613458 * a - 0.0638541728 * b
    s_ = L - 0.0894841775 * a - 1.2914855480 * b
    l, m, s = l_ ** 3, m_ ** 3, s_ ** 3
    return (
        4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
    )


def in_gamut(rgb: tuple[float, float, float], eps: float = 1e-6) -> bool:
    return all(-eps <= c <= 1 + eps for c in rgb)


def fit_chroma(L: float, C: float, h: float) -> float:
    """Largest chroma <= C that stays inside sRGB at this lightness and hue."""
    if in_gamut(oklch_to_linear_rgb(L, C, h)):
        return C
    lo, hi = 0.0, C
    for _ in range(30):
        mid = (lo + hi) / 2
        if in_gamut(oklch_to_linear_rgb(L, mid, h)):
            lo = mid
        else:
            hi = mid
    return lo


def to_hex(rgb: tuple[float, float, float]) -> str:
    def enc(c: float) -> int:
        c = min(1.0, max(0.0, c))
        v = 12.92 * c if c <= 0.0031308 else 1.055 * c ** (1 / 2.4) - 0.055
        return round(v * 255)

    return "#{:02x}{:02x}{:02x}".format(*(enc(c) for c in rgb))


def luminance(rgb: tuple[float, float, float]) -> float:
    r, g, b = (min(1.0, max(0.0, c)) for c in rgb)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


@dataclass(frozen=True)
class Colour:
    L: float
    C: float
    h: float

    @property
    def rgb(self) -> tuple[float, float, float]:
        return oklch_to_linear_rgb(self.L, self.C, self.h)

    @property
    def hex(self) -> str:
        return to_hex(self.rgb)

    @property
    def css(self) -> str:
        return f"oklch({self.L * 100:.1f}% {self.C:.3f} {self.h:.1f})"


def contrast(a: Colour, b: Colour) -> float:
    la, lb = luminance(a.rgb), luminance(b.rgb)
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)


WHITE = Colour(1.0, 0.0, 0.0)


def ramp(h: float, peak_chroma: float) -> dict[int, Colour]:
    out = {}
    for step, L, k in zip(STEPS, LIGHTNESS, CHROMA_CURVE):
        out[step] = Colour(L, fit_chroma(L, peak_chroma * k, h), h)
    return out


# ---------- semantic roles with contrast guarantees ----------
class ContrastError(Exception):
    pass


def pick(r: dict[int, Colour], start: int, against: Colour, minimum: float, direction: int) -> tuple[int, Colour]:
    """Walk the ramp from `start` (darker if direction=+1, lighter if -1) until contrast >= minimum."""
    idx = STEPS.index(start)
    while 0 <= idx < len(STEPS):
        c = r[STEPS[idx]]
        if contrast(c, against) >= minimum:
            return STEPS[idx], c
        idx += direction
    raise ContrastError(f"no step from {start} reaches {minimum}:1")


def soft(r: dict[int, Colour], dark: bool) -> Colour:
    """Quiet tinted background for tags, selected rows and alerts. Dark mode: low lightness, half chroma (no glare)."""
    if not dark:
        return r[100]
    h = r[500].h
    return Colour(0.30, fit_chroma(0.30, r[500].C * 0.45, h), h)


def build_theme(dark: bool, neutral: dict[int, Colour], accent: dict[int, Colour],
                status: dict[str, dict[int, Colour]], checks: list[dict]) -> dict[str, Colour]:
    t: dict[str, Colour] = {}
    d = -1 if dark else 1  # direction towards more contrast against the surface

    def chk(name: str, fg: Colour, bg: Colour, need: float) -> None:
        ratio = contrast(fg, bg)
        checks.append({"theme": "dark" if dark else "light", "pair": name, "ratio": round(ratio, 2),
                       "need": need, "ok": ratio >= need})

    if not dark:
        t["surface"] = neutral[50]
        t["surface-raised"] = Colour(0.995, min(neutral[50].C, 0.004), neutral[50].h)
        t["surface-sunken"] = neutral[100]
        t["surface-inverse"] = neutral[950]
        t["border"] = neutral[200]
        t["border-strong"] = neutral[300]
        _, t["border-control"] = pick(neutral, 500, neutral[50], 3.0, d)
        t["text"] = neutral[950]
        _, t["text-muted"] = pick(neutral, 600, t["surface-sunken"], 4.5, d)
        _, t["text-subtle"] = pick(neutral, 500, t["surface"], 3.0, d)
        t["text-inverse"] = neutral[50]
    else:
        nC, nh = neutral[950].C, neutral[950].h
        t["surface"] = Colour(0.205, nC, nh)          # deep but not black: less glare, room for elevation
        t["surface-raised"] = Colour(0.255, nC, nh)
        t["surface-sunken"] = Colour(0.170, nC, nh)
        t["surface-inverse"] = neutral[100]
        t["border"] = neutral[800]
        t["border-strong"] = neutral[700]
        _, t["border-control"] = pick(neutral, 500, neutral[900], 3.0, d)
        t["text"] = neutral[50]
        _, t["text-muted"] = pick(neutral, 400, t["surface-raised"], 4.5, d)
        _, t["text-subtle"] = pick(neutral, 500, t["surface"], 3.0, d)
        t["text-inverse"] = neutral[900]

    # Accent: a solid fill for the primary action, with on-accent text that passes 4.5:1.
    solid_start = 400 if dark else 600
    on_dark_text = neutral[950]
    s_step = solid_start
    while True:
        cand = accent[s_step]
        on = WHITE if contrast(WHITE, cand) >= contrast(on_dark_text, cand) else on_dark_text
        if contrast(on, cand) >= 4.5 and contrast(cand, t["surface"]) >= 3.0:
            break
        nxt = STEPS.index(s_step) + (1 if not dark else -1)
        if not 0 <= nxt < len(STEPS):
            raise ContrastError("accent: no solid step gives 4.5:1 text and 3:1 against the surface")
        s_step = STEPS[nxt]
    t["accent"] = accent[s_step]
    t["on-accent"] = on
    hover_idx = STEPS.index(s_step) + (1 if not dark else -1)
    t["accent-hover"] = accent[STEPS[max(0, min(len(STEPS) - 1, hover_idx))]]
    t["accent-soft"] = soft(accent, dark)
    _, t["accent-text"] = pick(accent, 300 if dark else 700, t["accent-soft"], 4.5, d)
    _, t["focus"] = pick(accent, 400 if dark else 500, t["surface"], 3.0, d)
    t["selection"] = accent[800] if dark else accent[200]

    for name, r in status.items():
        t[f"{name}-soft"] = soft(r, dark)
        _, t[f"{name}-text"] = pick(r, 300 if dark else 700, t[f"{name}-soft"], 4.5, d)
        sstep = 400 if dark else 600
        while True:
            cand = r[sstep]
            on = WHITE if contrast(WHITE, cand) >= contrast(on_dark_text, cand) else on_dark_text
            if contrast(on, cand) >= 4.5:
                break
            nxt = STEPS.index(sstep) + (1 if not dark else -1)
            if not 0 <= nxt < len(STEPS):
                raise ContrastError(f"{name}: no solid step gives 4.5:1 text")
            sstep = STEPS[nxt]
        t[name] = r[sstep]
        t[f"on-{name}"] = on

    chk("text / surface", t["text"], t["surface"], 4.5)
    chk("text / surface-sunken", t["text"], t["surface-sunken"], 4.5)
    chk("text-muted / surface", t["text-muted"], t["surface"], 4.5)
    chk("text-muted / surface-sunken", t["text-muted"], t["surface-sunken"], 4.5)
    chk("text-subtle / surface (large text, icons)", t["text-subtle"], t["surface"], 3.0)
    chk("on-accent / accent", t["on-accent"], t["accent"], 4.5)
    chk("accent / surface (control edge)", t["accent"], t["surface"], 3.0)
    chk("accent-text / surface", t["accent-text"], t["surface"], 4.5)
    chk("accent-text / accent-soft", t["accent-text"], t["accent-soft"], 4.5)
    chk("focus / surface", t["focus"], t["surface"], 3.0)
    chk("border-control / surface (input and checkbox edge)", t["border-control"], t["surface"], 3.0)
    chk("border-control / surface-raised (input edge)", t["border-control"], t["surface-raised"], 3.0)
    for name in status:
        chk(f"{name}-text / {name}-soft", t[f"{name}-text"], t[f"{name}-soft"], 4.5)
        chk(f"on-{name} / {name}", t[f"on-{name}"], t[name], 4.5)
    return t


# ---------- non-colour scales ----------
def type_scale(base: float, ratio: float) -> dict[str, str]:
    names = ["xs", "sm", "base", "lg", "xl", "2xl", "3xl", "4xl"]
    out = {}
    for i, n in enumerate(names):
        px = base * ratio ** (i - 2)
        if i <= 3:
            out[n] = f"{px / 16:.4g}rem"
        else:  # fluid for display sizes: phone size -> desktop size
            small = base * ratio ** (i - 2 - 1)
            out[n] = (f"clamp({small / 16:.4g}rem, {small / 16:.4g}rem + {(px - small) / 16 * 2:.3g}vw, "
                      f"{px / 16:.4g}rem)")
    return out


DENSITY = {"compact": 0.875, "regular": 1.0, "airy": 1.15}
RADIUS = {"sharp": (2, 4, 6, 8), "soft": (4, 8, 12, 16), "round": (8, 12, 20, 28)}


def spacing(density: str) -> dict[str, str]:
    k = DENSITY[density]
    base = [0, 2, 4, 8, 12, 16, 20, 24, 32, 40, 48, 64, 80, 96]
    return {str(i): f"{round(v * k) / 16:.4g}rem" for i, v in enumerate(base)}


def shadows(neutral_h: float, dark: bool) -> dict[str, str]:
    c = f"oklch(20% 0.02 {neutral_h:.0f} / {{a}})"
    if dark:  # depth in dark mode comes mostly from lighter surfaces; shadows stay subtle and darker
        c = "oklch(0% 0 0 / {a})"
        mul = 2.2
    else:
        mul = 1.0
    def a(x: float) -> str:
        return c.format(a=f"{min(0.9, x * mul):.2f}")
    return {
        "sm": f"0 1px 2px {a(0.06)}, 0 1px 1px {a(0.04)}",
        "md": f"0 2px 4px {a(0.06)}, 0 4px 12px {a(0.08)}",
        "lg": f"0 4px 8px {a(0.06)}, 0 12px 32px {a(0.12)}",
        "xl": f"0 8px 16px {a(0.08)}, 0 24px 56px {a(0.16)}",
    }


# ---------- output ----------
def css_block(selector: str, theme: dict[str, Colour], extra: dict[str, str] | None = None, indent: str = "  ") -> str:
    lines = [f"{selector} {{"]
    for k, v in theme.items():
        lines.append(f"{indent}--color-{k}: {v.hex}; /* {v.css} */")
    for k, v in (extra or {}).items():
        lines.append(f"{indent}--{k}: {v};")
    lines.append("}")
    return "\n".join(lines)


def render_css(args, neutral, accent, status, light, dark, scales) -> str:
    head = [
        "/* Design tokens: generated by ui-tokens/scripts/tokens.py. Re-run the script to change them;",
        f" * do not hand-edit colours. Command: tokens.py {' '.join(sys.argv[1:])}",
        " * Use only the semantic names (--color-surface, --color-text, --color-accent ...) in components;",
        " * the ramps (--neutral-*, --accent-*) are for rare special cases. */",
        "",
    ]
    ramps = [":root {"]
    for name, r in [("neutral", neutral), ("accent", accent), *status.items()]:
        for s, c in r.items():
            ramps.append(f"  --{name}-{s}: {c.hex};")
    ramps.append("}")
    scale_lines = [":root {", "  color-scheme: light dark;"]
    for k, v in scales.items():
        scale_lines.append(f"  --{k}: {v};")
    scale_lines.append("}")
    light_shadow = {f"shadow-{k}": v for k, v in shadows(neutral[500].h, False).items()}
    dark_shadow = {f"shadow-{k}": v for k, v in shadows(neutral[500].h, True).items()}
    parts = head + ["\n".join(ramps), "", "\n".join(scale_lines), "",
                    css_block(':root, [data-theme="light"]', light, light_shadow), "",
                    "@media (prefers-color-scheme: dark) {",
                    css_block('  :root:not([data-theme="light"])', dark, dark_shadow, indent="    ").replace("\n}", "\n  }"),
                    "}", "",
                    css_block('[data-theme="dark"]', dark, dark_shadow), "",
                    BASE_CSS]
    return "\n".join(parts) + "\n"


BASE_CSS = """/* Browser surfaces and base: themed so nothing ships with browser defaults. */
html { background: var(--color-surface); color: var(--color-text); font-family: var(--font-body);
  font-size: 100%; line-height: var(--leading-body); -webkit-text-size-adjust: 100%; text-rendering: optimizeLegibility; }
body { margin: 0; }
h1, h2, h3, h4 { font-family: var(--font-display); line-height: var(--leading-tight); text-wrap: balance;
  letter-spacing: var(--tracking-tight); margin: 0; }
p { text-wrap: pretty; max-width: var(--measure); }
::selection { background: var(--color-selection); color: var(--color-text); }
:focus-visible { outline: 2px solid var(--color-focus); outline-offset: 2px; border-radius: var(--radius-sm); }
input, textarea { caret-color: var(--color-accent); }
a { color: var(--color-accent-text); text-underline-offset: 0.2em; text-decoration-thickness: 1px; }
a:hover { text-decoration-thickness: 2px; }
table, .tabular { font-variant-numeric: tabular-nums; }
* { scrollbar-color: var(--color-border-strong) transparent; }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: 0.01ms !important; animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important; scroll-behavior: auto !important; }
}"""


def tailwind_theme(light: dict[str, Colour]) -> str:
    lines = ["/* Tailwind v4: put after @import \"tailwindcss\"; maps utilities (bg-surface, text-muted ...) to the tokens. */",
             "@theme inline {"]
    for k in light:
        lines.append(f"  --color-{k}: var(--color-{k});")
    for k in ["xs", "sm", "md", "lg", "xl"]:
        lines.append(f"  --radius-{k}: var(--radius-{k});")
    for k in ["sm", "md", "lg", "xl"]:
        lines.append(f"  --shadow-{k}: var(--shadow-{k});")
    lines.append("  --font-sans: var(--font-body);")
    lines.append("  --font-display: var(--font-display);")
    lines.append("}")
    return "\n".join(lines) + "\n"


def preview_html(css: str, checks: list[dict], light: dict[str, Colour]) -> str:
    rows = "".join(
        f"<tr><td>{c['theme']}</td><td>{c['pair']}</td><td class='tabular'>{c['ratio']}:1</td>"
        f"<td>{'pass' if c['ok'] else 'FAIL'} (needs {c['need']})</td></tr>" for c in checks)
    sw = "".join(f"<div class='sw' style='background:var(--color-{k})'><span>{k}</span></div>" for k in light)
    return f"""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Token preview</title>
<style>{css}
body {{ padding: var(--space-6); display: grid; gap: var(--space-8); max-width: 72rem; margin: auto; }}
.row {{ display: flex; flex-wrap: wrap; gap: var(--space-4); align-items: center; }}
.sw {{ width: 7.5rem; height: 4.5rem; border-radius: var(--radius-md); border: 1px solid var(--color-border);
  display: flex; align-items: flex-end; padding: var(--space-2); }}
.sw span {{ font-size: var(--text-xs); background: var(--color-surface-raised); color: var(--color-text);
  padding: 0 var(--space-1); border-radius: var(--radius-xs); }}
.btn {{ font: inherit; font-weight: 600; min-height: 2.75rem; padding: 0 var(--space-5); border-radius: var(--radius-md);
  border: 1px solid transparent; cursor: pointer; transition: background var(--duration-fast) var(--ease-out); }}
.btn-primary {{ background: var(--color-accent); color: var(--color-on-accent); }}
.btn-primary:hover {{ background: var(--color-accent-hover); }}
.btn-secondary {{ background: var(--color-surface-raised); color: var(--color-text); border-color: var(--color-border-strong); }}
.btn:disabled {{ opacity: .5; cursor: not-allowed; }}
.field {{ display: grid; gap: var(--space-2); max-width: 22rem; }}
.field input {{ font: inherit; min-height: 2.75rem; padding: 0 var(--space-3); border-radius: var(--radius-md);
  border: 1px solid var(--color-border-control); background: var(--color-surface-raised); color: var(--color-text); }}
.hint {{ color: var(--color-text-muted); font-size: var(--text-sm); }}
.panel {{ background: var(--color-surface-raised); border: 1px solid var(--color-border); border-radius: var(--radius-lg);
  box-shadow: var(--shadow-md); padding: var(--space-6); display: grid; gap: var(--space-4); }}
.chip {{ display: inline-flex; align-items: center; min-height: 1.75rem; padding: 0 var(--space-3); border-radius: 999px;
  font-size: var(--text-sm); font-weight: 600; }}
table {{ border-collapse: collapse; width: 100%; font-size: var(--text-sm); }}
td {{ border-bottom: 1px solid var(--color-border); padding: var(--space-2); }}
</style></head><body>
<h1 style="font-size:var(--text-4xl)">Token preview</h1>
<p class="hint">Every pair below is computed, not eyeballed. Switch themes with the buttons.</p>
<div class="row"><button class="btn btn-secondary" onclick="document.documentElement.dataset.theme='light'">Light</button>
<button class="btn btn-secondary" onclick="document.documentElement.dataset.theme='dark'">Dark</button></div>
<section class="panel"><h2 style="font-size:var(--text-2xl)">Today's orders</h2>
<p>Twelve orders are waiting. The oldest was placed at 6:40 and is due at 9:00.</p>
<div class="row"><button class="btn btn-primary">Start next order</button><button class="btn btn-secondary">Print list</button>
<button class="btn btn-primary" disabled>Saving</button></div>
<div class="field"><label for="n">Customer name</label><input id="n" value="Amaka Obi"><span class="hint">As it appears on the order.</span></div>
<div class="row">
<span class="chip" style="background:var(--color-success-soft);color:var(--color-success-text)">Ready</span>
<span class="chip" style="background:var(--color-warning-soft);color:var(--color-warning-text)">Due soon</span>
<span class="chip" style="background:var(--color-danger-soft);color:var(--color-danger-text)">Late</span>
<span class="chip" style="background:var(--color-info-soft);color:var(--color-info-text)">New</span>
<span class="chip" style="background:var(--color-accent-soft);color:var(--color-accent-text)">Selected</span></div>
</section>
<section><h2 style="font-size:var(--text-xl)">Roles</h2><div class="row">{sw}</div></section>
<section><h2 style="font-size:var(--text-xl)">Type scale</h2>
{''.join(f'<div style="font-size:var(--text-{n})">{n}: Fresh bread every morning</div>' for n in ['4xl','3xl','2xl','xl','lg','base','sm','xs'])}
</section>
<section><h2 style="font-size:var(--text-xl)">Contrast checks</h2><table>{rows}</table></section>
</body></html>"""


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--hue", type=float, required=True, help="accent hue in OKLCH degrees (0-360): 25 red, 50 orange, "
                   "75 amber, 110 olive, 145 green, 185 teal, 230 blue, 265 indigo, 300 violet, 340 pink")
    p.add_argument("--accent-chroma", type=float, default=0.16, help="accent colourfulness at its peak: 0.08 muted, "
                   "0.16 clear (default), 0.24 vivid; clipped to what the screen can show")
    p.add_argument("--neutral-hue", type=float, help="hue for greys (default: the accent hue)")
    p.add_argument("--neutral-chroma", type=float, default=0.012, help="tint of the greys: 0 pure grey, 0.012 "
                   "slight warmth/coolness (default), 0.03 clearly tinted")
    p.add_argument("--status-chroma", type=float, default=0.15, help="colourfulness of success/warning/danger/info")
    p.add_argument("--density", choices=list(DENSITY), default="regular", help="spacing scale")
    p.add_argument("--radius", choices=list(RADIUS), default="soft", help="corner radii")
    p.add_argument("--base", type=float, default=16, help="body text size in px (16 minimum for phones)")
    p.add_argument("--scale", type=float, default=1.25, help="type scale ratio: 1.2 calm/dense, 1.25 default, 1.333 bold")
    p.add_argument("--font-body", default='"Inter", ui-sans-serif, system-ui, sans-serif',
                   help="body font stack (self-host the font)")
    p.add_argument("--font-display", default=None, help="display font stack (default: same as body)")
    p.add_argument("--out", help="write the CSS here (default: print)")
    p.add_argument("--tailwind", action="store_true", help="also print/append a Tailwind v4 @theme block")
    p.add_argument("--preview", help="write an HTML preview page here (open it with design_shots)")
    p.add_argument("--json", action="store_true", help="print tokens and checks as JSON instead of CSS")
    a = p.parse_args()

    if a.base < 16:
        print("warning: body text under 16px is hard to read on phones", file=sys.stderr)
    for sname, sh in STATUS_HUES.items():
        if sname in ("danger", "success") and abs((a.hue - sh + 180) % 360 - 180) < 20:
            print(f"warning: accent hue {a.hue:g} is close to {sname} ({sh:g}); the primary button may read as "
                  f"'{sname}'. Keep it only if the brand demands it, and give {sname} states an icon and words.",
                  file=sys.stderr)
    nh = a.hue if a.neutral_hue is None else a.neutral_hue
    neutral = ramp(nh, a.neutral_chroma)
    accent = ramp(a.hue, a.accent_chroma)
    status = {k: ramp(h, a.status_chroma) for k, h in STATUS_HUES.items()}
    checks: list[dict] = []
    try:
        light = build_theme(False, neutral, accent, status, checks)
        dark = build_theme(True, neutral, accent, status, checks)
    except ContrastError as e:
        print(f"error: {e}. Try another --accent-chroma or --hue.", file=sys.stderr)
        return 1

    r = RADIUS[a.radius]
    scales: dict[str, str] = {
        "font-body": a.font_body,
        "font-display": a.font_display or a.font_body,
        "font-mono": 'ui-monospace, "JetBrains Mono", "SFMono-Regular", Menlo, monospace',
        **{f"text-{k}": v for k, v in type_scale(a.base, a.scale).items()},
        "leading-tight": "1.15", "leading-snug": "1.3", "leading-body": "1.55",
        "tracking-tight": "-0.02em", "tracking-wide": "0.04em",
        "measure": "68ch",
        **{f"space-{k}": v for k, v in spacing(a.density).items()},
        "radius-xs": f"{r[0] / 16:.4g}rem", "radius-sm": f"{r[0] / 16:.4g}rem", "radius-md": f"{r[1] / 16:.4g}rem",
        "radius-lg": f"{r[2] / 16:.4g}rem", "radius-xl": f"{r[3] / 16:.4g}rem", "radius-full": "999px",
        "duration-fast": "150ms", "duration-base": "220ms", "duration-slow": "360ms",
        "ease-out": "cubic-bezier(0.22, 1, 0.36, 1)", "ease-in-out": "cubic-bezier(0.65, 0, 0.35, 1)",
        "ease-spring": "cubic-bezier(0.34, 1.4, 0.64, 1)",
        "z-raised": "10", "z-sticky": "100", "z-overlay": "1000", "z-toast": "1100",
        "tap-min": "2.75rem",
    }

    failed = [c for c in checks if not c["ok"]]
    if a.json:
        print(json.dumps({"light": {k: v.hex for k, v in light.items()}, "dark": {k: v.hex for k, v in dark.items()},
                          "scales": scales, "checks": checks}, indent=2))
        return 1 if failed else 0

    css = render_css(a, neutral, accent, status, light, dark, scales)
    if a.tailwind:
        css += "\n" + tailwind_theme(light)
    if a.out:
        with open(a.out, "w") as f:
            f.write(css)
        print(f"wrote {a.out}")
    else:
        print(css)
    if a.preview:
        with open(a.preview, "w") as f:
            f.write(preview_html(css, checks, light))
        print(f"wrote {a.preview}")
    worst = sorted(checks, key=lambda c: c["ratio"] / c["need"])[:3]
    print(f"contrast: {len(checks) - len(failed)}/{len(checks)} pairs pass; tightest: "
          + ", ".join(f"{c['theme']} {c['pair']} {c['ratio']}:1" for c in worst), file=sys.stderr)
    for c in failed:
        print(f"FAIL {c['theme']} {c['pair']}: {c['ratio']}:1 (needs {c['need']})", file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
