# Content script files

Six ordered classic-script files (not ES modules) loaded into one shared global scope.

| Load order | File | Role |
|---|---|---|
| 1 | `core.js` | Constants, state, `io`/`mediaIo` observers, verdict rule, utility fns |
| 2 | `occlusion.js` | Occlude/reveal/block media: `attachIndicator`, `occlude`, `blockMedia`, `revealAll` |
| 3 | `discovery.js` | Image/shadow-DOM discovery: `watch`, `handleImg`, `consider`, `routeImg`, `sweep` |
| 4 | `sampler.js` | Frame sampling: `startSampling`, `drawFrame`, `gifFrame`, `watchMedia`, `watchBlobImg` |
| 5 | `backgrounds.js` | CSS background-image: `watchBgEl`, `bgClassify`, `watchBackground` |
| 6 | `init.js` | `MutationObserver` bootstrap, initial `sweep()`, `DOMContentLoaded` wiring |

**Convention:** every top-level binding (`const`, `let`, `function` name) is declared in
exactly one file. Top-level initializers (observers, Maps, Sets) that run at load time
live in `core.js` so later files only contain function declarations and bootstrap.
