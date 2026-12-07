<img src="build/icon-1024.png" width="160" alt="Kobzar icon">

# Kobzar

Runs a Marp-exported HTML deck as a real two-screen presentation:

- **Audience screen**: the slides, full screen on the projector.
- **Presenter screen**: Marp's presenter view (current and next slide, notes, timer), kept in sync.
- **Slide strip**: real thumbnails docked under the presenter window; click one to jump.
- **Live red pen** (⌘⇧D, clear with ⌘⇧X), drawn on the presenter screen and mirrored on the projector.
- **Blackout** (B), **student picker** from a CSV class list (S for the next student),
  and a **handout PDF** of chosen or presented slides.

Formerly *Marp Presenter*. Named after the *kobzar* (кобзар), the wandering Ukrainian bard
who held a crowd with songs and stories, and the title of Taras Shevchenko's best-known book.
Settings from Marp Presenter are copied over on first launch.

Website: https://gauthiervasseur.github.io/kobzar/

## Develop

```sh
npm install
npm start                 # pick a deck, or: npm start -- path/to/deck.html
MP_DEBUG=1 npm start      # verbose navigation/IPC tracing
```

## Build

```sh
npm run dist              # dist/Kobzar-arm64.dmg and dist/Kobzar-x64.dmg
./build/make-icns.sh      # redraw the icon (build/make-icon.swift) into build/icon.icns
```

The app is ad-hoc signed (`scripts/adhoc-sign.mjs`), not notarized: on first launch, macOS
needs System Settings › Privacy & Security › Open Anyway.

## Release and website

- Push a tag such as `v1.0.1` (after bumping `version` in package.json): the **Release**
  workflow builds both DMGs on a Mac runner and attaches them to a GitHub release.
- Every push to `main` publishes `website/` to GitHub Pages (**Deploy website** workflow).
  The download buttons point at `releases/latest/download/Kobzar-<arch>.dmg`.
