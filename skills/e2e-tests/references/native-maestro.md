# Native e2e with Maestro

**Status: experimental, run once on an emulator.** One Expo app in Expo Go on an Android emulator (API 37, Maestro
2.12.1, Windows), on 2027-01-01. iOS, development and release builds are **NOT VERIFIED on a device**, and nothing was
run on a real phone: those parts come from Maestro's documentation (read on 2026-11-11 at docs.maestro.dev). Say which of
the two a report rests on.

## What you, the user, supply

The kit does not install a platform and the assistant never starts one for you.

| Need | For |
|---|---|
| Java 17 or newer (`java -version`) | the Maestro CLI |
| The Maestro CLI | every native run |
| Android: Android Studio with a virtual device running, or a phone with USB debugging on | Android |
| iOS: a Mac with Xcode and its command line tools (`xcode-select --install`), and a simulator | iOS simulators only (real devices are not described in the documentation) |
| The app installed on that device or simulator, already built | every run; Maestro does not install it |
| For Expo: Expo Go with a running dev server, or a development or EAS build | Expo and React Native |

Install the Maestro CLI (from the documentation):

- macOS: `curl -fsSL "https://get.maestro.mobile.dev" | bash`, or Homebrew: `brew tap mobile-dev-inc/tap`,
  `brew trust --formula mobile-dev-inc/tap/maestro`, `brew install mobile-dev-inc/tap/maestro`
- Linux: `curl -fsSL "https://get.maestro.mobile.dev" | bash`
- Windows: download `maestro.zip` from the Maestro GitHub releases page, extract it to `C:\maestro`, add
  `C:\maestro\bin` to `PATH`, restart the terminal. The documentation prefers macOS or Linux over WSL2.

Check with `maestro --version`.

Android Studio does not put `adb` on the `PATH`. Look in the SDK before saying there is none: on Windows
`export PATH="$PATH:$LOCALAPPDATA/Android/Sdk/platform-tools"` (bash).

## What the assistant does

1. Check there is a target: `maestro list-devices` or `adb devices`. If there is none, **stop** and tell the user to
   start an emulator, a simulator or a device (`maestro start-device --platform android` is documented for Android and
   iOS).
2. Write flows from the bucket's "Done when", where the project keeps them (`.maestro/` or `e2e/maestro/`).
3. Run them and report the real output.
4. Gather the screenshots and, if `scripts/e2e-shots.mjs` is installed, publish them (see below).

## A flow

```yaml
appId: com.example.myapp
---
- launchApp:
    clearState: true
- tapOn: "Sign in"
- inputText: "ada@example.com"
- assertVisible: "Welcome, Ada"
- takeScreenshot: login-welcome
```

- `takeScreenshot` takes a name **without** an extension and may include a subfolder (`checkout/payment`). A path
  with `..` fails.
- `assertVisible` retries for about 7 seconds before it fails. For anything slower use `extendedWaitUntil` with a
  `timeout`.
- For one flow file for both platforms, write `appId: ${APP_ID}` and run `maestro test -e APP_ID=<id> flow.yaml`.
- Put the steps every flow shares in a subflow and call it with `runFlow`.

## Expo Go on an Android emulator

The app runs inside Expo's container (`appId: host.exp.exponent`), so your own `appId` does not work. Before the first
flow:

1. Start the dev server in the background: `npx expo start --localhost`, and wait until
   `curl -s http://localhost:8081/status` says `packager-status:running`.
2. `adb reverse tcp:8081 tcp:8081`, so the emulator reaches it.
3. Build the bundle once, so the first flow does not time out:
   `curl -s -o /dev/null "http://localhost:8081/node_modules/expo-router/entry.bundle?platform=android&dev=true&hot=false"`
   (the path of an Expo Router app).

Then open the app from a flow:

```yaml
appId: host.exp.exponent
---
- launchApp:
    stopApp: true
    clearState: true
# Expo Go is waited for first: a link sent while it is still starting can be dropped.
- extendedWaitUntil:
    visible: 'Development servers'
    timeout: 60000
- openLink: exp://127.0.0.1:8081
```

- After its data is cleared, Expo Go shows its developer menu over the app once: close it under `runFlow: when:`.
- Its floating "Tools" button lies over the app's buttons: switch it off in that menu.
- To test that data survives a restart, `launchApp` with `stopApp: true` and `clearState: false`, then open the link
  again.

**Development build, EAS build or release build:** use `launchApp` with the app's bundle id (iOS) or package name
(Android).

## The command to connect (put it in `AGENTS.md`)

```
maestro test --test-output-dir e2e-out .maestro   # e2e
```

- `maestro test <folder>` runs the flow files in a folder; `--test-output-dir <dir>` sets where screenshots and other
  artifacts go; `--device <id>` and `--platform <android|ios|web>` pick the target.
- A failed flow exits 1. A pipe such as `| tail` hides that: read the exit code of `maestro` itself.

## When a step does not find an element

`No visible element found` for text that is in the app can mean it is off the screen. `adb exec-out uiautomator dump
/dev/tty` prints every element with its bounds. A bottom edge above the top edge means the element is not on screen.
Check whether the app is at fault before changing the flow: in the run above, a notice had pushed a field off a phone
screen.

## Screenshots into a pull request

They are written to `<output dir>/<timestamp>/<flow name>/takeScreenshot/<name>.png`; those of a failed step to
`<flow name>/screenshots/`. Copy the PNGs into `e2e-out/shots/` and publish that folder (copying and publishing were
not part of the run above):

```
node scripts/e2e-shots.mjs publish --dir e2e-out/shots --subdir <branch name>
```

`e2e-shots.mjs` reads only the PNGs directly inside the folder it is given.

## Web with Maestro

Maestro can drive Chromium (the documentation calls web support beta, with `url:` in the header instead of `appId:`
and `--headless`). For a web app use the Playwright recipe instead, which is proven here.

## Not settled

- iOS, simulators included, and real devices: nothing here was run on them.
- The full reference for `tapOn`, `inputText` and `launchApp`: read docs.maestro.dev before writing anything longer
  than the forms above.
