# Vertex Desktop

Vertex Studio is an Electron coding workspace with the copper-and-charcoal Orbit interface, functional Task/Review/Tests/Editor/Settings tabs, a repository picker, three draft starters, a source editor, and configurable chat-completions provider. The terminal CLI/TUI remains available separately.

## Complete workflow

1. Open a trusted Git repository and describe a task.
2. Discover tracked source files. Paths are ranked by task keywords; up to 80 supported text files are offered from the first 1,000 ranked paths. Hidden paths, links, binaries, and files over 24 KB are excluded.
3. Select 1–12 relevant files and preview the exact JSON source payload (32,000 characters maximum). The task is also sent. A typed API key lasts for the session. Save provider securely encrypts it for the current Windows user and binds it to the full base URL. The portable ZIP contains no user settings. Use a local HTTP endpoint or an HTTPS endpoint and enter its exact model ID.
4. Generate a coordinated patch, review each before/after pair, and approve application in the native dialog. This milestone edits existing files, with one unique replacement region per file. Include a larger region for related edits within one file.
5. Enter your project's test command and approve the exact command and working directory. Vertex shows output, exit code, termination reason, and duration. Commands run with your user permissions, with a two-minute / 512 KB limit. A zero exit code verifies that command, not overall task correctness.

Use Open source file to edit an existing supported file in the selected repository. Save checks for external changes. Type `/help` in the task box for desktop commands. The Orbit assistant animates during work. Select a Git repository from **Select folder**, choose **Local**, and click **Ask** to discover source context; context selection and patch approval are still explicit.

## Recovery

Vertex checks every source snapshot before any write, then checks each file again before replacement. Original and proposed contents are recorded in `patch-recovery.json` in Electron's user-data directory before applying. Before each replacement, Vertex records its file identity. Recovery restores a file when its identity and contents match the recorded replacement. Concurrently changed files are preserved and reported for manual recovery. A failed rollback blocks subsequent patches until resolved. On restart, the desktop offers recovery of interrupted work. The journal contains source code but no API key. Keep it until recovery is complete; successful or recovered journals are replaced by the next application.

This is recovery across multiple individually atomic file replacements, not an atomic filesystem transaction. External editors should remain idle during application. Newly created/deleted files and automated test-failure repair are not supported yet.

## Development

Electron Forge 8 loads a default export from `plist` through its packaging dependencies. The dev-only adapter in `tools/plist-compat` exposes the patched parser’s named XML functions as that default. Remove the override and adapter together when Electron Packager, Universal and OSX Sign support named imports. Check `npm ls plist plist-modern` and `npm run make` in the desktop directory when updating Forge.

From the repository root: `npm ci`, then copy `dist/workspace-review.cjs` to `desktop/workspace-review.cjs`. In `desktop`, run `npm install` and `npm start`.

Dependency-free desktop regression checks:

```
npm --prefix desktop test
```

On Windows, open **More tools** in the task composer, choose **Computer Use**, select an application window, and start the preview. The status becomes **Preview active** once a frame arrives. Use **Stop and close** or Escape to end the session.

The Windows desktop workflow also runs `npm --prefix desktop run test:window-preview`. This opens a synthetic app window, verifies that its changing pixels appear in the preview, and checks that stopping ends the video track.

The regression fixture creates a Git repository with an implementation and a test, applies both edits, runs Node against the project test, and verifies the result. It also tests stale files, injected partial failures, concurrent edits, restart recovery, context validation, and nonzero command results. Provider tests use mocked responses; they do not establish live-model performance.

`.github/workflows/desktop-preview.yml` builds the Windows installer and portable `Vertex-win-x64.zip` on pushes to `work/**` or `main`. The preview is unsigned. No competitor benchmark has been run.


## Studio visual system

The default shell is a native-feeling copper/charcoal desktop layout inspired by the supplied Orbit screenshot. It includes horizontal Task, Review, Tests, Editor, and Settings tabs; an animated SVG Orbit robot; Select folder; Local execution mode; a multiline task editor; and three draft starter buttons. **Ask** initiates the existing discovery workflow, not unattended arbitrary computer control. The only implemented execution mode is Local. The source selection, model-provider, approved patch, test-approval, recovery, Windows Computer Use preview, and slash command operations remain available. Direct image attachments are not supported; the image affordance explains this rather than claiming otherwise.

To capture the real desktop start screen in GUI smoke, set `VERTEX_HOME_SCREENSHOT` to an output PNG path. The test checks the five tab controls, three starters, and switching between Task, Tests, and Settings.
