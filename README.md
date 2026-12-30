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
   To try the GPX pairing, choose the PDF and `samples/demo.gpx` together.
3. Outside: **Start GPS**, wait for about ±5 m, stand at the start, **Reset trip**, go.

## Using it

| Control | What it does |
|---|---|
| −0.1 / −0.01 / +0.01 / +0.1 | Correct the trip. Hold to repeat. |
| Prev / Next | Snap the trip to a note (or PDF marker) and zero the partial. Tap quickly to walk through several. |
| 📍 Snap | Make the note closest to your GPS position the active one, set the trip to its distance and the partial to 0.00. **Undo** stays for 4 seconds. Dashed when there is no GPS position or the file has no coordinates (PDF). |
| Lock scroll / Live follow | Stop the strip to read ahead, then return to your position. Dragging the strip pauses it for 5 seconds; **Resume Live GPS** returns at once. |
| Tap **Trip km** or **Reset** | Reset, or type an exact distance. |
| Tap **Partial** | Zero the partial. |

The partial restarts by itself at each note, so it compares directly with the printed one (can be switched off in the menu).
Leaving Sim mode brings back your real trip.

**Keyboard / Bluetooth remote:** `+` `-` = ±0.01, `→` `←` = ±0.1, `↓` `↑` = next / previous note, `S` = snap to the closest note, `Space` = lock scroll
(play/pause in Sim mode). Menu > *Remote keys* shows the name of any key received; assign it in `KEYMAP` in `js/config.js`.
The remote must act as a *keyboard*: volume and media buttons are not passed on to web pages.

## How the app follows you

The strip moves continuously. When the trip equals the distance of a note, the **top edge** of that note is exactly on the red line;
between two notes the strip moves in proportion to the distance ridden. It never snaps: corrections, **Prev**, **Next** and **Snap**
glide to their place in about 1.6 seconds (`glideSeconds` in `js/config.js`). The line is at the top of the strip, so nothing older is
visible above the current note. Menu > *Reading line* moves it down if you want to keep earlier notes in view.

The note to come has a red bar. It turns green at the moment its top edge meets the line, and stays green for up to 25 m (less if the
next note is close). With coordinates, this uses your place on the route of the file, so an inaccurate trip does not matter.

The pill under the menu button shows what moves the strip: **GPX Locked** (or *GPX Ready* before the first position, *Off Track*
beside the track), **Coord Match** or **Tripmeter**. In automatic mode the first one that is possible is used, in this order.

### With a GPX track

Choose the roadbook and its `.gpx` together in **Open file**, or add the track later with Menu > **Add GPX**. It works with PDFs too:
your position is projected onto the track, and the distance along it moves the strip, so nothing adds up to an error.

- **Matching** looks 0.5 km back and 2 km ahead of the last place, and prefers legs in your riding direction: crossings and returning
  legs do not take over. The whole track is searched at the first position, when you tap **Snap**, and after 500 m off the track.
- **Off Track (XX m)** appears beyond 50 m (slider in the menu). The strip waits where it was and continues when you are back.
- **±** is a trim that is added to the distance along the track. It stays, also after **Snap**; *Clear trim* in the menu removes it.
- **Prev**, **Next**, **Reset** and tapping the trip shift the roadbook against the track until you tap **Snap**.
- **Snap** goes to your exact place on the track, not to the distance of the closest note, because the place is known.
- **Sync Length** stretches the track to the total of the roadbook, for differences up to 10%. For a PDF, the last marker must be at
  the finish. It is not needed when the notes have coordinates: they are pinned to the track one by one.

The thresholds are at the top of `js/gpxEngine.js` (`offTrackThresholdMeters`, `searchWindowBehindKm`, `searchWindowAheadKm`...).

### Without a GPX track

| | Coordinates (Mode A) | Tripmeter (Mode B) |
|---|---|---|
| Used for | `.rdbk` and OpenRally files with coordinates | PDFs, files without coordinates, or a route more than 5 km away |
| A note is reached | when you come within the capture radius | when the trip reaches its distance |
| The next note becomes active | when you move away again, or reach the one after it | 25 m further on (the capture radius), or at the next distance |
| Trip | corrected at every note (can be switched off) | only by you |
| Off-route warning | yes, with **Snap to nearest waypoint** | not possible: a PDF does not contain the route |

Menu > *Tracking* > *Follow by* overrides the automatic choice. A trip corrected with the ± buttons is left alone at the next note.

**Sim mode** sends made-up GPS positions (along the GPX track, or Mode A) or distances (Mode B) through the same engine. **Detour** leaves the route,
to try the warning. The overlay shows the mode, the distance to the next note, the GPS quality and the last trigger; *Debug
overlay* in the menu keeps it on during real rides.

**Snap** compares your position with every note. If the closest one is still ahead, it stays active and the tag shows how far it is;
the trip counts on from its distance and is corrected when you get there. Where the route overlaps itself, the note near the active
one and in your riding direction is preferred by up to 15 m each (`snapPreferenceMeters`). The off-route message uses the same function.

### Tuning

Choose your **Vehicle** in the menu first, then use the sliders. All thresholds and presets are at the top of
`js/trackingEngine.js` (`TRACKING_CONFIG`, `TRACKING_PRESETS`). Slider values saved on the phone win over the file.

| | Road bike | Motorcycle | Car | If too low | If too high |
|---|---|---|---|---|---|
| `captureRadius` | 20 m | 30 m | 35 m | notes are missed | notes come early, close junctions blur |
| `minMoveMeters` | 3 m | 4 m | 5 m | trip creeps at standstill | tight bends are cut short |
| `maxAccuracyMeters` | 15 m | 20 m | 25 m | gaps under trees or between houses | bad fixes distort the trip |
| `exitMeters` | 6 m | 10 m | 12 m | advances before the junction | advances late |
| `offRouteMeters` | 40 m | 60 m | 80 m | false warnings | late warnings |

These are starting points, not measured values. Ride a short known loop with the debug overlay on and look at *Last*:
`exited (closest 22 m)` with a 25 m radius means you nearly missed the note, so increase the radius. Speed hardly matters for
the radius, because the app checks the whole line between two GPS fixes.

## PDF calibration

A marker belongs on the **top edge** of its note, because that edge is what meets the reading line. The app looks for the edge itself.
Roadbook boxes all have the same height, whether the next note is 50 m or 5 km away. With only a start and a finish marker the
scroll is therefore **only roughly right in between**. Every extra marker makes it exact at that note.

- **Auto-detect** reads the total distances from the PDF's text and places a marker on the top edge of each note. Always check the blue markers.
- It cannot read scans. For those, tap each important note and type its total distance. The marker jumps to the top edge of
  the box; untick *Put it on the top edge* to keep the exact spot.
- *Two roadbook columns per page* and *Crop page margins* are in the menu. Markers are remembered per file.
- Markers from earlier versions are moved to the top edge the first time you open the file.

## Roadbook files

- **`.rdbk`** version 1, as published at <https://rdbk.app/standard/>: a ZIP with `roadbook.json`. The file contains no distances.
  They are computed from its GPS track, as the standard prescribes.
- **OpenRally GPX** (Rally Navigator and others), also when zipped.
- **GPX track** to go with any of them (`<trkpt>`, or `<rtept>` if there is no track). Chosen together with another roadbook, an OpenRally GPX counts as the track.
- **Other JSON/XML variants**: fields are matched by name. The app warns you when it does this.
- If nothing matches, the **file inspector** opens and shows the structure. Add your file's names to `ALIASES` at the top of
  `js/parser.js`, or add a parser in `parseDocument()`.

Not supported: roads drawn point by point around a note (the tulip shows the real turn angle instead), automatic playback of
voice notes (they have a button), and photos bundled separately in the archive.

## Good to know

- **Keep the app on screen.** Phones stop a web page's GPS when it is in the background or the screen is locked. When you come
  back, the missing part is added as a straight line and the app tells you.
- **Screen stays on:** needs iOS 16.4 or later, and iOS 18.4 or later for the installed app. Otherwise set Auto-Lock to *Never*.
- **After changing the code**, raise the number in `sw.js` and `VERSION` in `js/config.js`. Installed apps download it in the background and
  restart by themselves, but not while the GPS or Sim mode is on. The menu shows the version at the end. New files must also be listed in `sw.js`.
- Do not operate the app while riding on public roads.

## Files

    index.html          screens and dialogs
    css/style.css       layout, light and dark colours
    js/config.js        defaults, key mapping, CDN addresses
    js/app.js           interface, tripmeter, auto-scroll, simulator, calibration
    js/gpxEngine.js     GPX parser, place on the track, distance beside it
    js/strip.js         which distance is at the reading line, when a note is green
    js/trackingEngine.js  thresholds, GPS filter, waypoint state machine, trip, off-route recovery
    js/simulator.js     fake GPS for sim mode
    js/geo.js           Haversine distance and other geometry
    js/parser.js        .rdbk, OpenRally and best-effort parsers
    js/pdfview.js       PDF strip and distance detection
    js/tulip.js         tulip drawing
    js/demo.js          demo roadbook (a complete .rdbk v1 example)
    js/storage.js       remembers the last file, trip and settings
    sw.js, manifest.json, icons/     installation and offline start
    samples/            files to try the import with
    tests/              engine tests: node --test tests/*.mjs
