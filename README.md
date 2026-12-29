# Rally Roadbook Trainer

A web app for practising rally roadbooks. The strip scrolls by itself with your GPS distance, like a
motorised roadbook holder. It reads PDF, `.rdbk` and OpenRally GPX files, installs on the home screen and,
after the first visit, starts without a signal.

There is no build step and no server code. Your files stay on the phone.

## Put it on your phone

GPS and the screen wake lock only work on an **https://** address (or on `localhost`).

### GitHub Pages (recommended)

1. Create a public repository on GitHub and upload **the contents of this folder**, so that `index.html` is at the top level.
2. Repository **Settings > Pages > Build and deployment**: choose *Deploy from a branch*, `main`, `/ (root)`, then **Save**.
3. After a minute or two, open `https://<your-name>.github.io/<repository>/` on the phone.
4. Install it:
   - **iPhone (Safari):** Share > *Add to Home Screen*.
   - **Android (Chrome):** menu > *Add to Home screen* / *Install app*.
5. Start it from the new icon **once while online**, open your roadbook there, press **Start GPS** and allow *precise* location.
   (On iPhone the installed app does not share files with Safari, so open the roadbook in the installed app.)

### On your computer

    cd rally-roadbook
    python3 -m http.server 8000

Then open <http://localhost:8000>. A phone on the same Wi-Fi can load `http://<computer-ip>:8000`, but **without GPS**, as
that is not https. To test GPS on the phone before publishing:

- **Android over USB:** in desktop Chrome open `chrome://inspect` > *Port forwarding* > `8000` to `localhost:8000`, then open
  `http://localhost:8000` on the phone.
- **Any phone:** an https tunnel, for example `cloudflared tunnel --url http://localhost:8000`.

## First test, indoors

1. **Try the demo roadbook** > menu > **Sim mode** > **Play**. Move the slider.
2. Menu > **Open file** > `samples/demo.rdbk`, then `samples/demo-roadbook.pdf`. In the PDF, press **Auto-detect**, then **Done**.
3. Outside: **Start GPS**, wait for about ±5 m, stand at the start, **Reset trip**, go.

## Using it

| Control | What it does |
|---|---|
| −0.1 / −0.01 / +0.01 / +0.1 | Correct the trip. Hold to repeat. |
| Prev / Next | Snap the trip to a note (or PDF marker) and zero the partial. Tap quickly to walk through several. |
| Lock scroll / Live follow | Stop the strip to read ahead, then return to your position. Dragging the strip locks it too. |
| Tap **Trip km** or **Reset** | Reset, or type an exact distance. |
| Tap **Partial** | Zero the partial. |

With `.rdbk` files the partial restarts by itself at each note, so it compares directly with the printed one.
Leaving Sim mode brings back your real trip.

**Keyboard / Bluetooth remote:** `+` `-` = ±0.01, `→` `←` = ±0.1, `↓` `↑` = next / previous note, `Space` = lock scroll
(play/pause in Sim mode). Menu > *Remote keys* shows the name of any key received; assign it in `KEYMAP` in `js/config.js`.
The remote must act as a *keyboard*: volume and media buttons are not passed on to web pages.

## PDF calibration

Roadbook boxes all have the same height, whether the next note is 50 m or 5 km away. With only a start and a finish marker the
scroll is therefore **only roughly right in between**. Every extra marker makes it exact at that note.

- **Auto-detect** reads the total distances from the PDF's text and places a marker at each one. Always check the blue markers.
- It cannot read scans. For those, tap each important note and type its total distance.
- *Two roadbook columns per page* and *Crop page margins* are in the menu. Markers are remembered per file.

## Roadbook files

- **`.rdbk`** version 1, as published at <https://rdbk.app/standard/>: a ZIP with `roadbook.json`. The file contains no distances.
  They are computed from its GPS track, as the standard prescribes.
- **OpenRally GPX** (Rally Navigator and others), also when zipped.
- **Other JSON/XML variants**: fields are matched by name. The app warns you when it does this.
- If nothing matches, the **file inspector** opens and shows the structure. Add your file's names to `ALIASES` at the top of
  `js/parser.js`, or add a parser in `parseDocument()`.

Not supported: roads drawn point by point around a note (the tulip shows the real turn angle instead), automatic playback of
voice notes (they have a button), and photos bundled separately in the archive.

## Good to know

- **Keep the app on screen.** Phones stop a web page's GPS when it is in the background or the screen is locked. When you come
  back, the missing part is added as a straight line and the app tells you.
- **Screen stays on:** needs iOS 16.4 or later, and iOS 18.4 or later for the installed app. Otherwise set Auto-Lock to *Never*.
- **After changing the code**, open the app twice: the first start still shows the stored version. New files must also be listed in `sw.js`.
- Do not operate the app while riding on public roads.

## Files

    index.html          screens and dialogs
    css/style.css       layout, light and dark colours
    js/config.js        defaults, key mapping, CDN addresses
    js/app.js           interface, tripmeter, auto-scroll, simulator, calibration
    js/geo.js           distance formula and GPS jitter filter
    js/parser.js        .rdbk, OpenRally and best-effort parsers
    js/pdfview.js       PDF strip and distance detection
    js/tulip.js         tulip drawing
    js/demo.js          demo roadbook (a complete .rdbk v1 example)
    js/storage.js       remembers the last file, trip and settings
    sw.js, manifest.json, icons/     installation and offline start
    samples/            files to try the import with
