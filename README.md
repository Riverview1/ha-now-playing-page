# Now Playing - a full-screen music page for Home Assistant

Album art and band photography on the left, time-synced lyrics on the right, on one
continuous surface that takes its colour from the record that is playing. Built to be
left running on a spare screen or a TV.

![Now Playing: band photography on the left dissolving into time-synced lyrics on the right, with the page tinted by the artwork](docs/screenshot.png)

---

## Before you start

**Time:** about 20 minutes. **You need to be an admin** of your Home Assistant.

You do NOT need to know how to code. You will copy two files into place, paste a few
lines of text, and click through some menus.

You need:

- Home Assistant (this was built on 2026.9, and nothing here is version-specific)
- At least one media player that reports **track title, artist and album art** -
  Spotify, Sonos, a Chromecast, Music Assistant, and so on
- A way to put files into Home Assistant's `config` folder. If you do not have one yet,
  Step 1 explains the options.

Optional, and the page works without them:

- **SpotifyPlus** for Spotify artist photos, the play queue, and the most reliable
  transport controls
- A free **fanart.tv** key for the best band photography (Step 8)

---

## Step 1 - Get the two card files into Home Assistant

The two files you need are in the `www` folder of this download:

- `now-playing-card.js`
- `lyrics-card.js`

Both must end up in Home Assistant's `config/www/` folder. Pick whichever way below you
already have set up - any one of them works, they all do the same thing.

**Option A - Studio Code Server or File editor add-on** (easiest if you have one)

1. Open the add-on.
2. In the file tree, find the folder called `www`. **If there is no `www` folder, create
   one** at the top level, next to `configuration.yaml`. The name is all lower case.
3. Upload or create the two `.js` files inside it.

**Option B - Samba share**

1. In Windows Explorer or macOS Finder, open `\\homeassistant\config` (Windows) or
   `smb://homeassistant/config` (Mac).
2. Open the `www` folder, creating it if it does not exist.
3. Drag both `.js` files in.

**Option C - Terminal / SSH add-on**

```
mkdir -p /config/www
# then copy the two .js files into /config/www/
```

### If you just created the www folder for the first time, restart Home Assistant

Home Assistant only starts serving that folder when it boots. Go to
**Settings -> System -> top-right power icon -> Restart Home Assistant**, and wait for it
to come back.

> Skipping this is the number one reason people get a blank page. If `www` already
> existed, you can skip the restart.

### Check it worked

In your browser, go to:

```
http://YOUR-HA-ADDRESS:8123/local/now-playing-card.js
```

You should see a wall of JavaScript code. **If you get a 404 page, the file is in the
wrong place** - it must be `config/www/`, not `config/`. Fix that before going on, because
nothing after this will work.

---

## Step 2 - Tell Home Assistant to load the two cards

1. Go to this address in your browser (replace with your own):

```
http://YOUR-HA-ADDRESS:8123/config/lovelace/resources
```

   > **Cannot find this in the menus?** That is normal. The Resources page is hidden
   > unless *Advanced Mode* is on. **Going to the URL directly works either way** - this
   > was tested with Advanced Mode off. If you would rather use the menus, turn it on
   > first: click your name at the bottom of the sidebar, then the *Advanced Mode*
   > toggle, then use **Settings -> Dashboards -> the three-dot menu -> Resources**.

2. Click **+ ADD RESOURCE** (bottom right).
3. In **URL**, type exactly:

```
/local/lyrics-card.js?v=1
```

4. For **Resource type**, choose **JavaScript module**.
5. Click **CREATE**.
6. Click **+ ADD RESOURCE** again and repeat for the second file:

```
/local/now-playing-card.js?v=1
```

   Again as a **JavaScript module**.

**Both files are required.** The Now Playing page does not draw its own lyrics - it
embeds the lyrics card. If you only add the first one you get a page with an empty
right-hand side.

> **What is the `?v=1` for?** Nothing, to Home Assistant. It is a trick to stop browsers
> caching an old copy. Whenever you edit one of these files later, change it to `?v=2`,
> then `?v=3`, and so on, or your browser will keep showing you the old version and you
> will think your edit did not work.

7. **Reload your browser with a hard refresh** - Ctrl+Shift+R (Windows) or Cmd+Shift+R
   (Mac). A normal refresh is often not enough.

---

## Step 3 - Create the 'what is playing' sensor

The page needs to know which player to follow. Rather than being locked to one speaker,
it reads a sensor whose **value is the name of whatever is playing right now**. That is
what keeps the screen from going blank when you move music between rooms.

1. Go to **Settings -> Devices & services -> Helpers** tab, or straight to:

```
http://YOUR-HA-ADDRESS:8123/config/helpers
```

2. Click **+ CREATE HELPER**.
3. Choose **Template**, then **Template a sensor**.
4. In **Name**, type exactly: `Active media player`
5. In **State template**, paste this:

```
jinja
{{ states.media_player
   | selectattr('state','eq','playing')
   | map(attribute='entity_id') | first | default('') }}
```

6. Click **SUBMIT**.

This creates `sensor.active_media_player`, which is what the card looks for by default.
**Name it exactly as above** and there is nothing to configure later.

> **Prefer to skip this?** You can point the card straight at one player instead - see
> Step 7. You will lose the automatic follow-the-music behaviour.

---

## Step 4 - Create the page

1. Open the dashboard you want the page on.
2. Click the **pencil icon** (top right) to edit it.
3. Click the **+** next to your existing view tabs, at the top.
4. Fill in:
   - **Title:** `Now Playing`
   - **Icon:** `mdi:play-circle-outline`
   - **URL:** `nowplaying`
5. Open the **View type** dropdown and choose **Panel (1 card)**.

   > **This part is not optional.** The card measures the browser window and lays itself
   > out to fill it. In any other view type it will be squeezed into a column and look
   > broken.

6. Click **SAVE**.

---

## Step 5 - Add the card

1. Still editing, on your new empty view, click **+ ADD CARD**.
2. Scroll to the very bottom of the list and choose **Manual**.
3. Delete whatever is in the box and paste this:

```
yaml
type: custom:now-playing-card
fade_start: 84
```

4. Click **SAVE**, then click **DONE** to leave edit mode.

You should now see the page. Start playing something if nothing is on.

---

## Step 6 - Did it work?

Play a song, then look for these, in this order:

| You should see | If you do not |
| --- | --- |
| The album art filling the left side | Go to **Troubleshooting**, first row |
| Track title, artist and album, bottom left | The card cannot find your player - Step 7 |
| A moving progress bar | Your player does not report position or track length; harmless. Casting from Navidrome? See Step 9 |
| Lyrics on the right, highlighting line by line | See **Troubleshooting**, third row |
| The photo changing every 25 seconds | Only album art was found for this artist - normal for some |

---

## Step 7 - Point it at your own equipment (only if needed)

If the page is blank or stuck on the wrong player, tell the card what to follow. Edit
the card (pencil -> click the card -> **SHOW CODE EDITOR**) and add whichever lines you
need:

```
yaml
type: custom:now-playing-card
fade_start: 84
# Follow one specific player instead of the sensor from Step 3:
source_sensor: media_player.your_player_here
# If you use SpotifyPlus, name its entity so artist photos and the queue work:
spotifyplus: media_player.your_spotifyplus_entity
```

To find an entity's exact name: **Settings -> Devices & services -> Entities**, search
for your speaker, and copy the **Entity ID** column.

---

## Step 8 - Better band photos (optional, 5 minutes)

Out of the box you get album art, plus photos from TheAudioDB and Wikipedia. Adding a
free fanart.tv key gets you the best of them - 1920x1080 shots, sometimes 4K.

1. Make a free account at <https://fanart.tv>.
2. Go to your profile and request a **personal API key**.
3. Edit the card and add the key:

```
yaml
type: custom:now-playing-card
fade_start: 84
fanart_key: paste-your-key-here
```

> Your key sits in your dashboard config, which anyone who can log into your Home
> Assistant can read. That is fine for a free read-only image key. Do not reuse a
> password there.

---

## Step 9 - Progress bar for Navidrome streams (optional)

**Skip this unless you cast from Navidrome** with an app such as Symfonium and the
progress bar stays empty. Some of those streams never tell Home Assistant how long the
track is. The card can ask Navidrome instead, but it needs this command to do it.

1. Open `configuration.yaml`, in the same `config` folder you used in Step 1.
2. Paste this at the bottom, replacing `YOUR-NAVIDROME-ADDRESS:4533` with your own
   server. If you already have a `rest_command:` section, add only the part below that
   first line to it.

```yaml
rest_command:
  navidrome_song:
    url: >-
      http://YOUR-NAVIDROME-ADDRESS:4533/rest/getSong.view?id={{ id | urlencode }}&u={{ u | urlencode }}&t={{ t | urlencode }}&s={{ s | urlencode }}&v={{ v | urlencode }}&c={{ c | urlencode }}&f=json
```

3. Save the file and restart Home Assistant.

**Keep the name `navidrome_song` exactly as it is**, and leave everything in `{{ }}`
alone. The card fills those in from the stream that is playing, so you do not type a
username or password here.

> If a lookup fails, the card does not try that track again until you reload the page.
> Reload after changing this command.

---

## Troubleshooting

| Symptom | What is wrong | Fix |
| --- | --- | --- |
| **Blank page, or a red box saying 'Custom element doesn't exist'** | The browser never loaded the card file | Hard refresh (Ctrl+Shift+R). Then check `/local/now-playing-card.js` loads in the browser. Then re-check Step 2 - the most common mistake is picking the wrong *Resource type*, which must be **JavaScript module** |
| **Blank page and you just created `www`** | Home Assistant is not serving the folder yet | Restart Home Assistant - end of Step 1 |
| **Everything works but the lyrics side is empty** | `lyrics-card.js` was not added as a resource | Step 2 - both files are required |
| **Lyrics never appear for one song** | That track is not in the LRCLIB database | Nothing to fix. Coverage is community-contributed and partial |
| **The page is squashed into a narrow column** | The view is not a Panel view | Step 4, point 5 |
| **No band photos, only album art** | Nothing found for this artist, or no fanart key | Try a well-known band to confirm it works, then Step 8 |
| **Console errors mentioning `theaudiodb` and CORS** | Expected, not a fault | TheAudioDB's image server does not send the header browsers want for colour-sampling. Photos still display. Ignore it |
| **You edited a card file and nothing changed** | Your browser cached the old copy | Bump `?v=1` to `?v=2` in Step 2, then hard refresh |

---

## All the options

Everything is optional; these are the defaults.

| Option | Default | What it does |
| --- | --- | --- |
| `source_sensor` | `sensor.active_media_player` | who is playing (Step 3), or a player entity directly |
| `spotifyplus` | `media_player.home_spotifyplus` | your SpotifyPlus entity, if you have one |
| `fallback` | `media_player.spotify_CHANGEME` | used when nothing else is playing |
| `photo_width` | `74` | % of the screen the sharp photo occupies |
| `fade_start` | `62` | % across the photo where it starts dissolving. **Higher = narrower fade and more of the picture kept.** The example uses 84 |
| `lyrics_align` | `right` | `right` or `left`; the layout follows |
| `slide_seconds` | `25` | seconds each photo is shown |
| `fade_seconds` | `2.5` | how long the crossfade takes |
| `fanart_key` | empty | your fanart.tv key; empty skips that source |
| `fanart_images` | `true` | |
| `wikipedia_images` | `true` | |
| `artist_images` | `true` | `false` = album art only |
| `show_lyrics` | `true` | `false` = photo only, full width |

---

## Where the pictures come from

Three photo sources are used because they cover **different artists**. That was measured,
not assumed:

| Artist | fanart.tv | TheAudioDB | Wikipedia |
| --- | --- | --- | --- |
| Radiohead | 12 | 4 | 4 |
| Mt. Joy | 0 | 0 | 4 |
| Jesse Welles | 5 | 0 | 0 |

Drop any one of them and real artists end up with nothing but album art. They are used
best-quality-first, since this usually ends up on a big screen.

Results, **including misses**, are cached in your browser for 30 days per artist, so this
works out at roughly three requests per new artist per month even with the page left
open all day. Temporary failures are deliberately not cached, so a rate limit or a
mistyped key does not lock an artist out for a month.

---

## Credits

Lyrics from [LRCLIB](https://lrclib.net). Artist images from [fanart.tv](https://fanart.tv),
[TheAudioDB](https://theaudiodb.com) and [Wikimedia Commons](https://commons.wikimedia.org).
Commons images carry their own licences, generally CC-BY-SA.
