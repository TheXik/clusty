# Pajama brand

Ship code from bed. Dark, quiet, terminal-native. The jokes are in the copy, never in the chrome. Think a good hotel at 2 a.m.: low light, one warm lamp, everything where you expect it.

## Icon

Chosen concept: **Moon Cursor**. A shell prompt `>` followed by a crescent moon where the cursor should be. Faint periwinkle pinstripes in the background are the pajama fabric. It reads at 60 px, says "terminal" and "night" in one glance, and stays premium.

| File | Use |
|---|---|
| `icon/export/AppIcon-1024.png` | iOS default (Any) appearance. Opaque, square, no rounded corners. |
| `icon/export/AppIcon-Dark-1024.png` | iOS Dark appearance. Transparent background, the system draws the dark backdrop. |
| `icon/export/AppIcon-Tinted-1024.png` | iOS Tinted appearance. Grayscale on black, the system applies the tint. |
| `icon/export/WatchIcon-1024.png` | watchOS. Opaque, art scaled to 84 % so nothing touches the circular mask. |
| `icon/src/layer-0-background.svg`, `layer-1-prompt-stars.svg`, `layer-2-moon.svg` | Layers for Icon Composer (iOS 26 Liquid Glass). Put the moon on the top layer so it gets the specular highlight. |
| `icon/src/*.svg` | Editable sources of every export. |
| `icon/concepts/*.svg`, `previews/icon-concepts.png` | The three concepts (A Nightcap, B Moon Cursor, C Pajama Window). |
| `previews/icon-variants.png` | Masked previews: default, dark, tinted (blue tint), watch, plus 60 px. |

Why B won: A (nightcap on `>_`) reads as cute and the cap turns into a blob at small sizes. C (striped window) looks like a jail cell. B is the only one that is still clear at 60 px.

## Yap Lord mark

A crown with a voice waveform cut out of its body. Files: `yaplord/yaplord.svg`, `yaplord/yaplord.pdf` (vector, use in the asset catalog as a Template Image with "Preserve Vector Data"), `yaplord/yaplord@1x/2x/3x.png` (25 pt). Single color, tint it at runtime. Default tint is `moon`. While Yap Lord is listening, the five bars animate (see Motion).

## Color tokens

Matches `ios/Pajama/Design/Theme.swift`. Dark only. Pajama never ships a light mode, it is a bedroom app.

| Token | Hex | Swift | Use |
|---|---|---|---|
| `bg` | `#090A0E` | `Theme.bg` | App background, terminal background |
| `surface` | `#13151C` | `Theme.surface` | Cards, rows |
| `surfaceHi` | `#1C1F29` | `Theme.surfaceHi` | Pressed rows, sheets, input bar |
| `hairline` | `#FFFFFF` at 8 % | `Theme.hairline` | Separators, card borders |
| `text` | `#EBEDF5` | `Theme.text` | Primary text |
| `dim` | `#8F96AD` | `Theme.dim` | Secondary text, paths, timestamps |
| `moon` (accent) | `#FAE39E` | `Theme.moon` | Primary actions, Yap Lord, focus, selection |
| `pajama` | `#8E9BFF` | (add if needed) | Icon stripes, Yap Lord listening ring. Use sparingly. |

Status colors (`ClaudeStatus.color`). Each chip is the color at 100 % for the dot and label, and 12 % for the fill.

| Status | Hex | Symbol | Chip label |
|---|---|---|---|
| working | `#61ADFF` | `sparkle` | working |
| idle | `#8F96AD` | `moon.zzz` | idle |
| done | `#59D98C` | `checkmark` | done |
| waiting | `#FFB840` | `hand.raised.fill` | needs you |
| error | `#FF6B73` | `exclamationmark.triangle.fill` | error |

`waiting` is the only status that should ever pull attention (badge, haptic, sort to top). Everything else stays calm.

## Type

- **SF Pro** for all UI. Titles: SF Pro Display Semibold. Body: SF Pro Text Regular 17. Labels: SF Pro Text Medium 13, uppercase off, tracking default.
- **SF Mono** for anything that came from a terminal: tab titles, paths, commands, ports, the terminal view itself (`Theme.mono`). Chip labels are SF Mono Medium 12, lowercase.
- Use Dynamic Type everywhere except inside the terminal view, which follows its own pinch-to-zoom size.
- Numbers in lists (ports, counts) use monospaced digits.

## Voice

Dry, short, a little smug. Lowercase is fine in chips and status lines, sentence case everywhere else. No exclamation marks except in exactly one place per screen at most. Never explain the joke. Errors are plain and useful first, funny second (or not at all).

### Empty states

| Screen | Title | Subtitle |
|---|---|---|
| No terminals | Suspiciously quiet. | Your Mac has no tabs open. Start one, or go back to sleep. |
| No groups | Free-range tabs. | Group them so Yap Lord knows who is who. |
| Search, no results | Nothing by that name. | Not even in scrollback. |
| No ports | Nothing listening on localhost. | Run a dev server and it shows up here. |
| All done | Everyone finished. | Rare. Screenshot it. |
| Bridge offline | Your Mac stopped answering. | Check that it is awake and on Tailscale. |

### Pairing

- Title: **Pair with your Mac**
- Body: Run `pajama pair` in a terminal on your Mac, then point this at the QR code.
- Scanning: Looking for a QR code…
- Confirm: Pair with **{macName}**? This phone will be able to type into every terminal on it.
- Face ID reason: Unlock Pajama to talk to your Mac.
- Success: Paired. Your Mac is now remote-controlled from bed.
- Expired QR: That code expired. Run `pajama pair` again, it is good for 5 minutes.
- Wrong network: Can't reach your Mac. Both devices need to be on the same Tailscale.

### Yap Lord states

| State (`agent.status`) | Line (rotate, never repeat back to back) |
|---|---|
| idle | Yap Lord is listening. Probably. / Say something bossy. / Hold to yap. |
| listening | Yapping… / Go on. / I'm all ears. Mostly crown. |
| thinking | Thinking… / Consulting the terminals. / Drafting orders. |
| acting | Bossing {n} terminals around / Delegating, as one does. / Sending {title} to work. |
| waiting for approval | Needs your royal nod. / Approve this one? / Your call, my liege. |
| approved | Decreed. |
| denied | Fine. Nobody moves. |
| error | That didn't work. {detail} |

Approval sheet: title is the plain action (`Type into "api-server"`), the command in SF Mono below it, buttons **Allow** (moon) and **Deny** (plain). No jokes on the approval sheet. It is the one place where you need to read carefully.

Watch: keep every line under 22 characters. Prefer `Yapping…`, `Thinking…`, `Bossing 4 tabs`, `Needs your nod`, `Done`.

### Notifications

- Waiting: **{title}** needs you. `{detail}`
- Done: **{title}** is done. Go look, or don't.
- Error: **{title}** hit an error.

## Motion

General: springs, no linear easing. Default `spring(response: 0.35, dampingFraction: 0.85)`. Respect Reduce Motion everywhere (replace movement with a 150 ms opacity crossfade).

### Yap Lord listening animation

The Yap Lord mark itself is the meter.

1. **Enter listening** (press and hold): the crown scales 1.0 to 1.08 with a spring (response 0.3, damping 0.7). A `pajama` ring fades in around it at 0 to 40 % opacity over 200 ms. Light haptic (`.impact(.light)`), and on the watch `.start`.
2. **Listening**: the five waveform bars track mic level. Each bar height = base height x (0.6 + 1.4 x level), level smoothed with a 60 ms attack and 180 ms release. Bars use per-bar offsets of 0, 40, 80, 40, 0 ms so the wave rolls out from the center. With silence the bars breathe at 0.6 to 0.75 over 1.6 s, ease in-out, so it never looks frozen. The ring pulses with the overall level (scale 1.0 to 1.15, opacity 25 to 45 %).
3. **Release, thinking**: bars settle to rest height over 250 ms. The ring stops pulsing and slowly rotates a 90 degree gradient arc (one turn per 1.2 s). Status line crossfades to a thinking line.
4. **Acting**: the crown tint stays `moon`, the arc speeds up to one turn per 0.8 s, and each terminal Yap Lord touches flashes its row's status dot once.
5. **Reply / idle**: the ring fades out over 300 ms, the crown scales back to 1.0. Success haptic only when an action completed, never for plain replies.

Watch: same sequence, ring only (no rotation) to save power, and bars capped at 30 fps.
