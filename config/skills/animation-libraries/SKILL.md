---
name: animation-libraries
description: Pick the right library for animation, motion graphics, 2D canvas drawing, 3D-in-HTML, GIF export, explainer videos or agent-activity UI, then build with it. Use when a task asks for animated UI, a motion graphic, a math or code explainer video, a Lottie file, an interactive canvas, a GIF, or a view of what agents are doing.
license: Written for RANDOM. The libraries named here keep their own licences (listed per library).
---

# Animation and motion libraries

Choose by **what is being made and where it runs**, not by habit. Before writing code with any of these, look up the
current API (Context7 or the library's docs): versions change names and options.

## Pick one

| Making | Use | Runs in | Licence |
|---|---|---|---|
| UI motion in a React or plain-JS app (enter/exit, layout, gestures, scroll) | **Motion** (`motiondivision/motion`, npm `motion`) | Browser | MIT |
| Timeline animation of DOM, SVG, CSS values or JS objects, no framework | **anime.js** (`juliangarnier/anime`, npm `animejs`) | Browser | MIT |
| Very small tweening core (a value from A to B with easing), to build your own | **Shifty** (`jeremyckahn/shifty`) or **Ola** (`franciscop/ola`, smooth live values) | Browser, Node | MIT |
| Older CreateJS / EaselJS projects | **TweenJS** (`CreateJS/TweenJS`); do not start new work on it | Browser | MIT |
| Interactive 2D canvas: shapes, drag and drop, layers, editors, diagrams | **Konva** (`konvajs/konva`) | Browser (canvas) | MIT |
| Vector drawing that can render to SVG, canvas or WebGL with one API | **Two.js** (`jonobr1/two.js`) | Browser | MIT |
| 3D scenes written as HTML elements (custom elements over WebGL) | **Lume** (`lume/lume`) | Browser | MIT |
| Designer-made animation (After Effects export) played in an app | **Lottie** (`airbnb/lottie-web`, `lottie-ios`, `lottie-android`) | Web, iOS, Android, React Native | Apache-2.0 / MIT |
| Code-driven explainer or product video, rendered to MP4 | **Remotion** (bundled `remotion-*` skills) | Node + browser | Remotion licence: check `remotion-license` |
| Animated explainers written as TypeScript generators, previewed live | **Motion Canvas** (`motion-canvas/motion-canvas`) | Node + browser | MIT |
| Mathematics animation (equations, graphs, proofs) | **Manim Community** (`ManimCommunity/manim`, Python) | Python, needs FFmpeg and LaTeX for formulas | MIT |
| Turning frames into a GIF in the browser or Node, fast and small | **gifenc** (`mattdesl/gifenc`) | Browser, Node | MIT |
| Showing what agents do (agent trees, tool calls, traces, handoffs) in a React app | **AffectUI** (`flohoeller/affectui`) as a reference or dependency | React | MIT |

Rules of thumb:
- Already on GSAP (the bundled `gsap-*` skills) or Motion? Stay on it; one animation engine per app.
- UI motion: animate `transform` and `opacity` only, respect `prefers-reduced-motion`, keep it under ~300 ms for
  interface feedback.
- Video work (Remotion, Motion Canvas, Manim) renders on the machine: say how long a render takes and where the file is.
- Lottie: get the `.json` (or `.lottie`) from the designer; do not hand-write Lottie JSON.
- Licences: everything above is permissive except Remotion, which has its own terms for companies. Check before
  using it in someone's commercial product.

## How to work

1. Say which library you picked and why in one line (what it is good at, what it runs on).
2. Install the current version with the project's package manager (Python: `pip install manim` in a virtual
   environment; it needs FFmpeg).
3. Build the smallest working version first (one shape moving, one frame rendered), run it, then grow it.
4. Check performance in the browser (60 fps on a mid phone for UI motion; no layout thrash) and the reduced-motion
   path.
5. For exported media (MP4, GIF, Lottie), open the file and check the first, middle and last frame before saying done.
