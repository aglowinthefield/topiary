# Desktop client

Topiary's Tauri 2 client opens an existing Topiary server in the operating system's webview. It does not bundle Chromium, Node, Git, Pi, or a local server. Repositories and agents stay on the server. Closing the app does not stop runs.

The client targets macOS, Windows, and Linux. The Linux native build and smoke test have been exercised. macOS and Windows still need native build and interaction checks before release. There are no publisher-signed installers or automatic updates yet.

## Connect

1. Join the server's Tailnet or trusted private network.
2. Open Topiary and enter the server address, such as `topiary.example.ts.net` or `100.64.0.10`. Without a port it uses 4317. Without a scheme it tries HTTPS first, then HTTP where HTTP is allowed. Do not include a board path.
3. For HTTP outside loopback, explicitly allow unencrypted HTTP. Use HTTPS if traffic is not already protected by your private network. On a Tailnet, `tailscale serve --bg --https=4318 http://<tailnet-ip>:4317` puts HTTPS in front of Topiary; then enter `topiary.example.ts.net:4318`.
4. Click **Connect**. The client checks `/api/status` and confirms that the root serves HTML before opening the server.

The client remembers the last validated address and reconnects to it on launch. The connection window stays hidden unless there is no saved address or the server is unreachable, and it hides again once you connect. Press `Cmd/Ctrl+,` to open Settings, where **Server > Change server…** switches servers. `Cmd/Ctrl+R` reloads Topiary after a server restart. On macOS and Linux the **Topiary** menu also has **Connect to another server…** and **Open Topiary in browser**. Windows has no menu bar: the page draws the title bar and its minimize, maximize and close buttons, and closing the window quits the app. External links, popup links, and HTTP(S) downloads open in your system browser. Custom URL schemes and blob downloads are not supported.

The server must serve both the API and frontend at the same origin. On the server, build the web UI, which the server then serves. For example, after replacing the example Tailnet address and hostname:

```sh
npm run build
TOPIARY_HOST=100.64.0.10 \
  TOPIARY_ALLOWED_HOSTS=topiary.example.ts.net \
  npm start
```

On Windows, set the variables with `setx` and start the server as [Windows](server.md#windows) describes. Use your existing service manager for a persistent server. Binding to a Tailnet address avoids exposing the listener on every network interface. HTTPS requires an HTTPS endpoint in front of Topiary, such as Tailscale Serve.

Topiary has no application authentication. The desktop client does not add any. Keep the server behind Tailnet access controls or another trusted boundary, not on the public internet. The first version supports direct connections, not interactive proxy login redirects, client certificates, self-signed certificates, or subpath deployments. The native health check does not share browser cookies.

If the server returns 403, add the hostname to `TOPIARY_ALLOWED_HOSTS`. If the API works but the UI does not, build the frontend and check that `TOPIARY_SERVE_UI` isn't `0`. A server going offline after connection can show the webview's error page. On macOS and Linux the native connection menu remains available; on Windows, close and reopen the app to get the connection window.

## Run and build

Install Node 24.10+, Rust, and the [Tauri platform prerequisites](https://v2.tauri.app/start/prerequisites/). These include Xcode tools on macOS, MSVC build tools and WebView2 on Windows, and GTK 3/WebKitGTK 4.1 development packages on Linux. A Linux build also needs the packaging dependencies listed by Tauri if you want installers.

```sh
npm ci
npm run desktop:dev
```

This runs only the desktop client. Start Topiary separately. In local development, connect to `http://127.0.0.1:5173`, where Vite proxies the API. The API-only development port is not a valid client destination.

To work on the UI against a remote server's boards, run only Vite and point its API proxy at that server:

```sh
TOPIARY_API_TARGET=http://topiary.example.ts.net:4317 npm run dev:ui
```

Connect the client to `http://127.0.0.1:5173`. UI edits hot-reload, while boards, cards, and agents come from the remote server. The remote server must list its hostname in `TOPIARY_ALLOWED_HOSTS`. If another Vite already holds port 5173, such as a service running `npm run dev`, add `TOPIARY_VITE_PORT=5174` and connect the client to that port instead.

Build on each target operating system:

```sh
npm run desktop:build
```

Installers appear under `src-tauri/target/release/bundle/`. For an unbundled debug executable, use `npm run desktop:build -- --debug --no-bundle`. Production distribution still requires platform signing and macOS notarization.

To keep a Mac's `/Applications/Topiary.app` current with `origin/main`, run `scripts/install-desktop.sh`. It rebuilds and reinstalls the app only when `src-tauri/` or `desktop/` changed since its last install, and it builds in a temporary worktree so your checkout is untouched. `scripts/install-desktop.sh --launchd` installs a launchd job that runs it every hour and logs to `~/Library/Logs/topiary-desktop-update.log`. A running app keeps its old code until you quit and reopen it.

## Test Windows or Apple Silicon from a headless server

The `Desktop installers` GitHub Actions workflow runs the Rust tests and builds installers on each target OS. It uploads each installer as an artifact for 14 days. It does not publish a release or require signing secrets. A successful build does not verify desktop interactions.

| Platform      | Runner           | Artifact                     | Installer                            |
| ------------- | ---------------- | ---------------------------- | ------------------------------------ |
| Windows x64   | `windows-latest` | `topiary-windows-x64-<commit>` | Unsigned NSIS `.exe`                 |
| Apple Silicon | `macos-15`       | `topiary-macos-arm64-<commit>` | Ad-hoc signed `.app` inside a `.dmg` |

The macOS job targets `aarch64-apple-darwin` and verifies the app's signature and ARM64 architecture. Ad-hoc signing needs no Apple account and does not establish publisher identity. The app is not notarized. Intel Macs are not included.

1. Push the branch containing `.github/workflows/desktop-installers.yml` and the desktop client. Changes to the workflow, desktop files, Rust files, or npm dependency files trigger a build on any branch.
2. On GitHub, open **Actions > Desktop installers** and select the run for your commit.
3. After your platform's job succeeds, download its artifact on that computer and extract the ZIP. Only run an artifact from your own trusted build.
4. On Windows, run the `.exe` installer. Windows may warn because it is unsigned. If WebView2 is missing, the installer downloads its runtime. On your Apple Silicon Mac, open the `.dmg`, drag Topiary into **Applications**, and open it from there.

If macOS blocks the app because the developer cannot be verified, use **System Settings > Privacy & Security > Open Anyway** after attempting to launch it. Managed Macs may prohibit this override. If macOS reports the app as damaged or the app exits immediately, capture the exact error rather than disabling Gatekeeper.

Once the workflow is on the repository's default branch, you can also use **Run workflow** and choose a branch. For the first branch-only build, use the push trigger; the manual-run button might not be available yet.

You do not need Node, Rust, Visual Studio, or Xcode on the computer running the installer. To connect through SSH, run this in a separate Windows PowerShell or macOS Terminal window and keep it open:

```powershell
ssh -N -L 4317:127.0.0.1:4317 your-user@your-server
```

Enter `http://127.0.0.1:4317` in the desktop client. This assumes the server serves both the API and built UI on port 4317. If the server runs `npm run dev`, forward to the supervisor's public UI port instead. Port 5173 proxies Vite's internal port 15173:

```powershell
ssh -N -L 4317:127.0.0.1:5173 your-user@your-server
```

The desktop address stays `http://127.0.0.1:4317`. The loopback HTTP connection travels through the encrypted SSH tunnel. No public listener or extra allowed hostname is needed.

On each platform, check that you can connect, drag cards between lanes, upload and download attachments, open external links, switch servers, and recover through **Connection settings** after closing the Topiary window. Avoid starting agent runs unless you intend to use paid model tokens.

## Tests

```sh
npx playwright install chromium
npm run desktop:test
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```

The Rust tests cover server validation, navigation boundaries, persisted settings, and real HTTP probe responses. The Playwright tests cover the connection form with a mocked native-command boundary.

The optional native smoke test needs Linux, a recent `xdotool` with `windowquit`, an isolated X11 display with a window manager, and a built debug executable. For example, with Xvfb and Xfwm4 installed:

```sh
npm run desktop:build -- --debug --no-bundle
xvfb-run -a sh -c '
  xfwm4 --compositor=off & wm=$!
  node --test tests/desktop-native.test.mjs
  result=$?
  kill "$wm"
  exit "$result"
'
```

Do not run it against your working desktop. It moves focus and clicks windows. `TOPIARY_DESKTOP_BINARY` can select another debug binary or a wrapper. The test uses a temporary server and settings directory, checks native command denial from the remote page, switches origins, reconnects repeatedly, and intercepts system-browser launches without opening a real browser. It also checks recovery after closing each window and verifies that closing the last visible window exits the app.

## Native boundary

`desktop/` contains the bundled connection form. Only its `connection` window gets the `connect` and `saved_server` commands. That window cannot navigate to remote content.

The server UI runs in a separate window that cannot call the connection commands. Server navigation stays on the selected origin. Other HTTP(S) destinations go to the system browser through native callbacks. These navigation rules are not a network firewall: the hosted application can still make web requests and embed resources allowed by its webview.

The page draws the title bar, so `allow_window_controls` grants the connected origin, in the `remote` window only, the window permissions it needs: start dragging, toggle maximize, is maximized, minimize and close. The `data-tauri-drag-region` strip moves the window and zooms or restores it on double-click, and on Windows the page's caption buttons use the rest. Do not add `remote.urls`, broad window wildcards, or opener permissions to the connection capability. An empty capability list is not a deny-all setting in Tauri. The configuration deliberately names only `connection`.
