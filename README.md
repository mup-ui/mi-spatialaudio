# mi-spatialaudio

A spatial audio app for desktop and mobile: load an MP3 (or the audio of an MP4), place the sound and yourself on a stage, move the sound with keyframes, and export the result as MP3 or as a visualized video.

Everything runs locally on your device. No uploads, no server.

## Features

- Import MP3 files, or MP4 files whose audio gets extracted
- Top-down stage with a draggable listener and a draggable sound source
- Distance affects volume, muffle, and echo; very close sources distort
- Keyframes so the source can move closer, circle, or drift away over time
- Lo-fi quality control to make audio sound like an in-game recording
- Presets: Clean, Game radio, Down the hall, Passing by
- Export to MP3, or to an MP4/WebM video with the stage visualized
- Works with mouse and touch

## Apps

A ready Windows build is committed in this repo: [`releases/Spatial-Audio-0.1.0-windows-portable.exe`](releases/Spatial-Audio-0.1.0-windows-portable.exe). Download it and run, no installation needed.

More installers are built automatically by GitHub Actions on every push to main and on pull requests. Download them from the run's Artifacts section (Actions tab, pick the latest "Build apps" run):

- `windows-exe`: NSIS installer and a portable exe
- `macos-dmg-pkg`: dmg and pkg for Intel and Apple Silicon. The builds are unsigned, so right-click > Open the first time on macOS
- `android-apk`: a debug APK you can install on Android (allow installing from unknown sources)

## Project layout

- `src/` - the app itself (plain HTML, CSS and JS, shared by every target)
- `main.js` - Electron entry point for the desktop apps
- `capacitor.config.json` - Capacitor config for the Android app
- `.github/workflows/build.yml` - builds all installers

## Local development

For the desktop app:

```
npm install
npm start
```

For the Android app:

```
npm install
npx cap add android
npx cap open android
```

For a quick try in any browser, just open `src/index.html`.

Notes: exports download through the browser on desktop; on Android they are written to the device's Documents folder. Video export records in real time, keep the screen on while it runs.
