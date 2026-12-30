/*
 * now-playing-card.js  —  a full-screen "what's playing" screen.
 *
 * Album art and band photography on the left, time-synced lyrics on the right.
 * Designed to be left running on a spare screen, so everything moves slowly and
 * nothing demands attention.
 *
 * The lyrics pane is the EXISTING <lyrics-card> element, embedded rather than
 * reimplemented — it already owns LRCLIB lookup, the offset controls, the
 * position-anchor guards and the coverage-gap handling.
 *
 * Bound to sensor.active_media_player, NOT SpotifyPlus: that sensor is the
 * reliable "what is actually playing" source, and home_spotifyplus sits
 * detached whenever playback was started from the phone — which would blank a
 * screen that is meant to run for hours.
 *
 * Images, in the order they appear:
 *   1. album art          entity_picture on the player            always
 *   2. Spotify artist photo   spotifyplus.get_artist (640x640)    near-always
 *   3. TheAudioDB fanart      up to 4 landscape 1280x720 shots    when known
 *   4. fanart.tv backgrounds  up to 4 at 1920x1080 or 4K           when known
 *   5. Wikipedia / Commons    up to 4 landscape shots, 1600 wide   gap-filler
 *
 * All three photo sources are kept because they cover different artists, not
 * because more is better: Radiohead 12/4/4, Mt. Joy 0/0/4, Jesse Welles 5/0/0
 * (fanart/audiodb/wikipedia). Any one of them alone leaves real gaps.
 *
 * TheAudioDB sends permissive CORS, so the fetch happens in the browser.
 * '123' is their current shared free key: 30 requests/minute, 429 past that.
 * There is no free registered key — the only private key is the $8/mo tier.
 * So the volume control is the cache, not the key: results (misses included)
 * persist in localStorage for 30 days keyed by artist, which makes this about
 * one request per new artist per month even with the page reloaded all day.
 *
 * Wikipedia was added because TheAudioDB's coverage has real holes: Mt. Joy and
 * Jesse Welles were both misses, and Wikipedia carries 7 usable shots for the
 * first. Its action API sends CORS only when called with origin=*, and unlike
 * TheAudioDB's image CDN the image host sends CORS too, so those slides can
 * also feed the wash colour. Same 30-day localStorage cache, 'wiki:' prefixed.
 * The work is in resolving the article, not fetching images - see _wikiTitle.
 */

const NP_LIVE = ['playing', 'paused', 'buffering'];
const AUDIODB = 'https://www.theaudiodb.com/api/v1/json';
const WIKI_API = 'https://en.wikipedia.org/w/api.php';
const FANART = 'https://webservice.fanart.tv/v3/music/';
const MUSICBRAINZ = 'https://musicbrainz.org/ws/2/artist';
// What counts as 'this article is about a musical act'. The disambiguation has
// to be VERIFIED, not assumed - 'Mt. Joy' on its own lands on Mount Joy, a
// borough in Pennsylvania.
const MUSIC_RE = /band|musician|singer|songwriter|rapper|duo|trio|group|music|composer/i;
const ADB_STORE = 'np-adb-cache-v1';
const ADB_TTL = 30 * 24 * 3600 * 1000;

class NowPlayingCard extends HTMLElement {
  setConfig(config) {
    this._config = Object.assign(
      {
        source_sensor: 'sensor.active_media_player',
        group_sensor: 'sensor.active_speaker_group',
        spotifyplus: 'media_player.home_spotifyplus',
        fallback: 'media_player.spotify_CHANGEME',
        audiodb_key: '123',
        // Slow on purpose. Ambient motion that hurries reads as "something
        // needs your attention" in peripheral vision.
        slide_seconds: 25,
        fade_seconds: 2.5,
        show_lyrics: true,
        artist_images: true,
        // Wikipedia/Commons, the gap-filler for artists TheAudioDB does not
        // carry. Set false to go back to the original two sources.
        wikipedia_images: true,
        // Your own free personal key from fanart.tv. It ships in a file served
        // from /local, readable by anyone who can reach your HA - fine for a
        // free read-only image key, but do not treat this slot as private.
        // Leave empty to skip fanart.tv entirely.
        fanart_key: '', // register a free personal key at fanart.tv
        fanart_images: true,
        // 'right' lets the photo run further across, because right-aligned
        // lyrics have a ragged LEFT edge that pulls away from the image.
        // 'left' restores the original look; the geometry below moves with it.
        lyrics_align: 'right',
        photo_width: 74, // % of screen the sharp photo occupies
        fade_start: 62, // % across the photo where it begins dissolving
      },
      config || {}
    );
    this._cache = new Map(); // artist -> [urls]
    this._images = [];
    this._idx = 0;
    this._artistKey = null;
    this._build();
  }

  getCardSize() {
    return 20;
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._root) return;
    if (this._lyrics) this._lyrics.hass = hass;
    this._sync();
    this._queueAlign();
  }

  connectedCallback() {
    clearInterval(this._slideTimer);
    this._slideTimer = setInterval(() => this._advance(), this._config.slide_seconds * 1000);
    this._onResize = () => this._queueAlign();
    window.addEventListener('resize', this._onResize);
  }

  disconnectedCallback() {
    clearInterval(this._slideTimer);
    if (this._onResize) window.removeEventListener('resize', this._onResize);
    clearTimeout(this._swapText);
    clearTimeout(this._swapCeiling);
    this._stopSwapObs();
  }

  /* ---------- which entity is actually playing ---------- */

  _pickEntity() {
    const h = this._hass;
    if (!h) return null;
    const from = (id) => {
      const s = h.states[id];
      return s && s.state && h.states[s.state] ? s.state : null;
    };
    const cands = [
      from(this._config.source_sensor),
      from(this._config.group_sensor),
      this._config.spotifyplus,
      this._config.fallback,
    ].filter(Boolean);
    for (const id of cands) {
      const s = h.states[id];
      if (s && NP_LIVE.includes(s.state)) return id;
    }
    return cands.find((id) => h.states[id]) || null;
  }

  _state() {
    const id = this._pickEntity();
    return id ? this._hass.states[id] : null;
  }

  /* ---------- duration for streams that don't report one ----------
     Cast speakers playing Symfonium's transcoded Navidrome stream never send a
     media_duration, and the bar is position / duration, so it sat dead. Navidrome
     knows the length, and the stream URL already carries working auth (u/t/s), so
     ask it through the rest_command.navidrome_song service (server-side: no CORS
     or LAN-route problem on a phone). Cached per track; a failed lookup is cached
     as 0 so it is not retried every tick. Players that DO report a duration
     (Spotify) never reach the lookup. */
  _duration(s) {
    const a = s && s.attributes;
    if (!a) return 0;
    if (a.media_duration) return a.media_duration;
    let p;
    try {
      let u = new URL(a.media_content_id || '');
      if (!/\/rest\/[^/]+\.view$/.test(u.pathname)) {
        // Beacon casts its own stream URL; its cover-art URL carries the same song id and auth.
        u = new URL(a.entity_picture || '');
        if (!/\/rest\/getCoverArt\.view$/.test(u.pathname)) return 0;
      }
      p = u.searchParams;
    } catch (e) {
      return 0;
    }
    let id = p.get('mediaId') || p.get('id');
    const cm = /^mf-([^_]+)_/.exec(id || '');
    if (cm) id = cm[1];
    if (!id) return 0;
    this._durCache = this._durCache || new Map();
    if (this._durCache.has(id)) return this._durCache.get(id) || 0;
    this._durCache.set(id, 0);
    this._hass
      .callWS({
        type: 'call_service',
        domain: 'rest_command',
        service: 'navidrome_song',
        service_data: {
          id,
          u: p.get('u') || '',
          t: p.get('t') || '',
          s: p.get('s') || '',
          v: p.get('v') || '1.13.0',
          c: p.get('c') || 'Symfonium',
        },
        return_response: true,
      })
      .then((r) => {
        const song =
          r && r.response && r.response.content &&
          r.response.content['subsonic-response'] &&
          r.response.content['subsonic-response'].song;
        const d = song && Number(song.duration);
        if (d > 0) {
          this._durCache.set(id, d);
          this._tick();
        }
      })
      .catch(() => {});
    return 0;
  }

  /* ---------- images ---------- */

  async _loadImages(artist, albumArt) {
    const key = (artist || '').toLowerCase();
    let extra = this._cache.get(key);
    if (!extra) {
      extra = [];
      if (this._config.artist_images && artist) {
        const [spotify, fanart, adb, wiki] = await Promise.all([
          this._spotifyArtistImage(artist),
          this._config.fanart_images ? this._fanartImages(artist) : [],
          this._audiodbImages(artist),
          this._config.wikipedia_images ? this._wikiImages(artist) : [],
        ]);
        if (spotify) extra.push(spotify);
        /* Order is by picture quality, because this runs on a TV: fanart.tv is
           1920x1080 (4K when it has one), TheAudioDB 1280x720, Wikipedia
           whatever the photographer uploaded. All three are kept because they
           genuinely cover different artists - measured: Radiohead 12/4/4,
           Mt. Joy 0/0/4, Jesse Welles 5/0/0. Dropping any one of them leaves
           somebody you actually play with nothing but album art. */
        const add = (urls) => {
          extra = extra.concat(urls.filter((u) => u && extra.indexOf(u) === -1));
        };
        add(fanart);
        add(adb);
        add(wiki);
      }
      this._cache.set(key, extra);
    }
    // Album art leads, then the band photography.
    const list = [albumArt, ...extra].filter(Boolean);
    this._images = list.length ? list : [];
    // Decode and sample every slide now, not at the moment it appears: the
    // colour field has to start moving WITH the crossfade, and an uncached
    // lookup lands a beat late. Results (misses included) are cached per URL.
    this._images.forEach((u) => {
      this._washColor(u);
    });
    this._idx = 0;
    this._paint();
  }

  // The player carries sp_artist_uri when SpotifyPlus is attached; when it is
  // not, fall back to searching by name so this still works off a phone-started
  // session.
  async _spotifyArtistImage(artist) {
    const h = this._hass;
    const sp = h.states[this._config.spotifyplus];
    try {
      let id = null;
      const uri = sp && sp.attributes.sp_artist_uri;
      const playingSameArtist =
        sp && (sp.attributes.media_artist || '').toLowerCase().includes(artist.toLowerCase());
      if (uri && playingSameArtist) id = uri.split(':').pop();
      if (id) {
        const r = await h.callWS({
          type: 'call_service',
          domain: 'spotifyplus',
          service: 'get_artist',
          service_data: { entity_id: this._config.spotifyplus, artist_id: id },
          return_response: true,
        });
        const a = (r.response && (r.response.result || r.response)) || {};
        return a.image_url || (a.images && a.images[0] && a.images[0].url) || null;
      }
      const r = await h.callWS({
        type: 'call_service',
        domain: 'spotifyplus',
        service: 'search_artists',
        service_data: { entity_id: this._config.spotifyplus, criteria: artist, limit_total: 1 },
        return_response: true,
      });
      const box = (r.response && (r.response.result || r.response)) || {};
      const first = (box.items || []).filter(Boolean)[0];
      return first ? first.image_url || (first.images || [])[0]?.url || null : null;
    } catch (err) {
      return null;
    }
  }

  // localStorage, not just the in-memory Map: this page gets reloaded, and a
  // reload used to re-ask TheAudioDB for artists it had already looked up.
  // Misses are stored too — Jesse Welles and Mt. Joy are permanent misses, and
  // retrying them forever is exactly the traffic that earns a 429.
  _adbStore() {
    try {
      const raw = localStorage.getItem(ADB_STORE);
      return raw ? JSON.parse(raw) : {};
    } catch (err) {
      return {};
    }
  }

  _adbRead(key) {
    const box = this._adbStore()[key];
    if (!box || Date.now() - box.t > ADB_TTL) return null;
    return box.v;
  }

  _adbWrite(key, urls) {
    try {
      const store = this._adbStore();
      // Drop anything expired while we are here so this cannot grow forever.
      for (const k of Object.keys(store)) {
        if (Date.now() - store[k].t > ADB_TTL) delete store[k];
      }
      store[key] = { t: Date.now(), v: urls };
      localStorage.setItem(ADB_STORE, JSON.stringify(store));
    } catch (err) {
      /* quota or private mode — the in-memory Map still works */
    }
  }

  async _audiodbImages(artist) {
    const ckey = (artist || '').toLowerCase();
    const hit = this._adbRead(ckey);
    if (hit) return hit;
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 7000);
      const r = await fetch(
        AUDIODB + '/' + this._config.audiodb_key + '/search.php?s=' + encodeURIComponent(artist),
        { signal: ctl.signal }
      );
      clearTimeout(t);
      // A 429 means we are over 30/min. Do NOT cache that as a miss, or a
      // burst would blacklist real artists for a month.
      if (!r.ok) return [];
      const j = await r.json();
      const a = (j.artists || [])[0];
      const urls = a
        ? [a.strArtistFanart, a.strArtistFanart2, a.strArtistFanart3, a.strArtistWideThumb].filter(
            Boolean
          )
        : [];
      this._adbWrite(ckey, urls);
      return urls;
    } catch (err) {
      return [];
    }
  }

  /* fanart.tv - the source built for exactly this, HD artist backgrounds for
     media centres. 1920x1080, sometimes a 4K one, sorted by the site's own
     likes so the best-regarded shots lead. Its image host sends CORS, so these
     feed the wash colour too.

     It is keyed by MusicBrainz ID, not by name, which is why _mbid exists. */
  async _fanartImages(artist) {
    const ckey = 'fanart:' + (artist || '').toLowerCase();
    const hit = this._adbRead(ckey);
    if (hit) return hit;
    if (!this._config.fanart_key) return [];
    try {
      const id = await this._mbid(artist);
      if (!id) {
        this._adbWrite(ckey, []);
        return [];
      }
      const r = await fetch(FANART + id + '?api_key=' + this._config.fanart_key);
      // 404 is a real 'nothing on file for this artist' and worth remembering.
      // Anything else (401 on a bad key, 5xx, a throttle) is transient and must
      // NOT be cached, or fixing the key would not take effect for 30 days.
      if (r.status === 404) {
        this._adbWrite(ckey, []);
        return [];
      }
      if (!r.ok) return [];
      const j = await r.json();
      const byLikes = (a) =>
        (a || []).slice().sort((x, y) => (+y.likes || 0) - (+x.likes || 0));
      const urls = []
        .concat(byLikes(j.artist4kbackground), byLikes(j.artistbackground))
        .map((x) => x && x.url)
        .filter(Boolean)
        .slice(0, 4);
      this._adbWrite(ckey, urls);
      return urls;
    } catch (err) {
      return [];
    }
  }

  /* MusicBrainz artist id. Quoted query and a score floor on purpose: the plain
     query happily returns The Beatles at score 50 for an artist it does not
     know, and handing a confident wrong id to fanart.tv would show another
     band's photographs under this one's name. */
  async _mbid(artist) {
    const ckey = 'mbid:' + (artist || '').toLowerCase();
    const hit = this._adbRead(ckey);
    if (hit !== null) return hit || null;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 7000);
    const r = await fetch(
      MUSICBRAINZ + '?query=' + encodeURIComponent('artist:"' + artist + '"') + '&fmt=json&limit=3',
      { signal: ctl.signal }
    );
    clearTimeout(timer);
    if (!r.ok) throw new Error('musicbrainz ' + r.status);
    const j = await r.json();
    const best = (j.artists || [])[0];
    const id = best && +best.score >= 90 ? best.id : '';
    this._adbWrite(ckey, id);
    return id || null;
  }

  /* Wikipedia / Wikimedia Commons. Added 2026-09-19 because TheAudioDB has real
     holes - Mt. Joy and Jesse Welles were both misses - and this fills them:
     measured 12 usable landscape shots for Radiohead, 7 for Mt. Joy, 5 for
     Mumford & Sons. Two things make it a better citizen than TheAudioDB too:
     the action API sends CORS when called with origin=*, and so does the image
     host, so these slides can also feed the wash colour instead of falling back
     to the album art. Three API calls per new artist, cached for 30 days. */
  async _wikiImages(artist) {
    const ckey = 'wiki:' + (artist || '').toLowerCase();
    const hit = this._adbRead(ckey);
    if (hit) return hit;
    try {
      const title = await this._wikiTitle(artist);
      if (!title) {
        // A real 'no article for this musician' - worth remembering.
        this._adbWrite(ckey, []);
        return [];
      }
      const j = await this._wikiApi({
        action: 'query',
        generator: 'images',
        titles: title,
        gimlimit: '50',
        prop: 'imageinfo',
        iiprop: 'url|mime|size',
        iiurlwidth: '1600',
      });
      const pages = (j && j.query && j.query.pages) || {};
      const urls = Object.values(pages)
        .map((p) => p.imageinfo && p.imageinfo[0])
        .filter(Boolean)
        // Raster, big enough, and properly landscape. The photo layer is a wide
        // box using cover, so a portrait shot is centre-cropped and the heads
        // come off - 1.3 is where that starts to show.
        .filter(
          (i) =>
            /jpeg|png/.test(i.mime) &&
            i.thumbwidth >= 900 &&
            i.thumbwidth / i.thumbheight >= 1.3
        )
        // Articles carry logos, signatures, maps and charts beside the
        // photographs; the filename is the only cheap way to tell them apart.
        .filter((i) => !/logo|signature|_map|chart|icon|award|cover|poster/i.test(i.thumburl))
        .slice(0, 4)
        .map((i) => i.thumburl);
      this._adbWrite(ckey, urls);
      return urls;
    } catch (err) {
      /* Transient - rate limit, timeout, network. Deliberately NOT cached: the
         same rule as TheAudioDB's 429, because caching a transient failure
         blacklists a real artist for a month. _wikiApi throws for exactly this
         reason rather than returning empty, which would be indistinguishable
         from a genuine miss. */
      return [];
    }
  }

  /* Resolving the article is the hard half, not fetching the images. 'Mt. Joy'
     alone lands on Mount Joy, a borough in Pennsylvania, and searching harder
     found Thee Silver Mt. Zion Memorial Orchestra - a real band, wrong one. So
     the candidates are verified against their own short descriptions, fetched
     for all of them in ONE batched call:
       Radiohead        -> 'English rock band'                  accept
       Mt. Joy (band)   -> 'American indie rock band'           accept
       Jesse Welles     -> 'American musician (born 1992)'      accept
       Mount Joy        -> 'Topics referred to by the same term' reject (a
                            disambiguation page, which has no images worth
                            showing and would otherwise pass on the word 'term') */
  async _wikiTitle(artist) {
    const s = await this._wikiApi({
      action: 'query',
      list: 'search',
      // The PLAIN name. Adding 'band OR musician' looks like it should help and
      // does the opposite - CirrusSearch reranks and Radiohead resolved to Ed
      // O'Brien, a member. Plain search puts the right article first and the
      // description check below does the rest.
      srsearch: artist,
      srlimit: '6',
    });
    const hits = ((s && s.query && s.query.search) || []).map((x) => x.title);
    if (!hits.length) return null;

    const d = await this._wikiApi({
      action: 'query',
      titles: hits.join('|'),
      prop: 'description',
    });
    const pages = (d && d.query && d.query.pages) || {};
    const desc = {};
    Object.values(pages).forEach((p) => {
      desc[p.title] = p.description || '';
    });

    const lower = (artist || '').toLowerCase();
    const ok = hits.filter((title) => {
      const text = desc[title] || '';
      if (!MUSIC_RE.test(text)) return false;
      // A disambiguation page has no images worth showing, and an album or
      // song page matches MUSIC_RE on its own description ('2000 album by
      // English rock band Radiohead') while carrying only cover art.
      return !/same term|disambiguation|\\balbum\\b|\\bsong\\b|\\bsingle\\b|discography|soundtrack|tour\\b/i.test(
        text
      );
    });
    if (!ok.length) return null;

    // Exact name beats a qualified title, which beats raw search rank.
    const rank = (title) => {
      if (title.toLowerCase() === lower) return 3;
      if (title.toLowerCase().indexOf(lower) === 0 && /\\((band|musician|singer|rapper|duo|group)\\)/i.test(title))
        return 2;
      return 1;
    };
    let best = ok[0];
    ok.forEach((title) => {
      if (rank(title) > rank(best)) best = title;
    });
    return best;
  }

  /* origin=* is what makes the action API send CORS headers; without it every
     one of these fails in the browser. A rate-limit notice comes back as plain
     text rather than JSON - THROW on it, so the caller can tell a temporary
     throttle apart from an artist who genuinely has no article. */
  async _wikiApi(params) {
    const qs = Object.keys(params)
      .map((k) => k + '=' + encodeURIComponent(params[k]))
      .join('&');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 7000);
    const r = await fetch(WIKI_API + '?' + qs + '&format=json&origin=*', { signal: ctl.signal });
    clearTimeout(timer);
    const txt = await r.text();
    if (txt.charAt(0) !== '{') throw new Error('wikipedia throttled');
    return JSON.parse(txt);
  }

  _advance() {
    if (this._images.length < 2) return;
    this._idx = (this._idx + 1) % this._images.length;
    this._paint();
  }

  // Two stacked layers, crossfaded — swapping one <img> src would flash.
  _paint() {
    const a = this._root.querySelector('#imgA');
    const b = this._root.querySelector('#imgB');
    if (!a || !b) return;
    const url = this._images[this._idx];
    if (!url) {
      a.style.backgroundImage = '';
      b.style.backgroundImage = '';
      this._root.querySelectorAll('.wash').forEach((w) => {
        w.style.backgroundImage = '';
        w.classList.remove('on');
      });
      return;
    }
    const showingA = a.classList.contains('on');
    const next = showingA ? b : a;
    const prev = showingA ? a : b;
    next.style.backgroundImage = `url("${url}")`;
    next.classList.add('on');
    prev.classList.remove('on');
    // The wash pair is driven off the SAME showingA flag as the photo pair, so
    // the two can never fall out of step - do not give it its own toggle.
    const wa = this._root.querySelector('#washA');
    const wb = this._root.querySelector('#washB');
    if (wa && wb) {
      const wNext = showingA ? wb : wa;
      const wPrev = showingA ? wa : wb;
      wNext.style.backgroundImage = 'url("' + url + '")';
      // Its own column, alongside its own image. The outgoing layer keeps
      // whatever it had until it has finished fading out.
      wNext.style.backgroundPosition = this._washColOf(url);
      wNext.classList.add('on');
      wPrev.classList.remove('on');
    }
    this._applyWash();
  }

  // Mirrors _paint. Same two-layer swap, its own pair: the field changes on
  // TRACK change (album art) while _paint's pair changes on every SLIDE.
  _paintField(url) {
    const a = this._root.querySelector('#fieldA');
    const b = this._root.querySelector('#fieldB');
    if (!a || !b) return;
    const showingA = a.classList.contains('on');
    const next = showingA ? b : a;
    const prev = showingA ? a : b;
    next.style.backgroundImage = 'url("' + url + '")';
    next.classList.add('on');
    prev.classList.remove('on');
  }

  /* ---------- render ---------- */

  _sync() {
    const s = this._state();
    const root = this._root;
    if (!s) return;
    const a = s.attributes;
    const title = a.media_title || '';
    const artist = a.media_artist || '';
    // Plain-http LAN art (cast apps) is blocked as mixed content on phones; HA's proxy copy isn't.
    // Beacon's Navidrome cover URL also fails in the browser; the proxy copy loads.
    const art = ((/^http:/i.test(a.entity_picture || '') || /\/rest\/getCoverArt\.view/.test(a.entity_picture || '')) && a.entity_picture_local)
      ? a.entity_picture_local
      : (a.entity_picture || a.sp_nowplaying_image_url || '');

    const sig = [title, artist, art].join('|');
    if (sig !== this._sig) {
      this._sig = sig;
      // The album art is the field behind everything, so the whole screen takes
      // its colour from the record that is playing.
      if (art) this._paintField(art);
      this._artUrl = art;
      this._applyWash();
      // Written by the callback once the block is INVISIBLE. Set straight
      // away it would change at full opacity and then fade - that is the jump
      // being removed, not a fix for it.
      const album = a.media_album_name || '';
      this._beginSwap(() => {
        root.querySelector('#t').textContent = title;
        root.querySelector('#a').textContent = artist;
        root.querySelector('#al').textContent = album;
      });
      const artistChanged = artist !== this._artistKey;
      this._artistKey = artist;
      if (artistChanged || !this._images.length) this._loadImages(artist, art);
      else {
        // Same artist, new track: refresh the album-art frame in place.
        this._images[0] = art || this._images[0];
        if (this._idx === 0) this._paint();
      }
    }
    this._tick();
  }

  _fmt(secs) {
    if (!isFinite(secs) || secs < 0) secs = 0;
    const m = Math.floor(secs / 60);
    const s = Math.floor(secs % 60);
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  _tick() {
    const s = this._state();
    const fill = this._root.querySelector('#fill');
    if (!s || !fill) return;
    const a = s.attributes;
    const dur = this._duration(s);
    if (!dur) {
      fill.style.width = '0%';
      return;
    }
    let pos = a.media_position || 0;
    if (s.state === 'playing' && a.media_position_updated_at)
      pos += (Date.now() - new Date(a.media_position_updated_at).getTime()) / 1000;

    // While the finger is down the bar follows the finger, not the clock.
    if (this._scrub !== null && this._scrub !== undefined) {
      pos = this._scrub * dur;
    } else if (this._seekHold) {
      // After releasing, HA still reports the OLD position until the player
      // acknowledges the seek, which would snap the bar backwards for a second
      // or two. Hold the requested position until a fresher anchor arrives.
      const anchor = a.media_position_updated_at
        ? new Date(a.media_position_updated_at).getTime()
        : 0;
      if (anchor > this._seekHold.at || Date.now() > this._seekHold.at + 6000) {
        this._seekHold = null;
      } else {
        pos = this._seekHold.pos + (s.state === 'playing' ? (Date.now() - this._seekHold.at) / 1000 : 0);
      }
    }
    pos = Math.min(Math.max(pos, 0), dur);
    fill.style.width = ((pos / dur) * 100).toFixed(2) + '%';
    this._root.querySelector('#now').textContent = this._fmt(pos);
    this._root.querySelector('#end').textContent = this._fmt(dur);
  }

  _build() {
    this.attachShadow({ mode: 'open' });
    const card = document.createElement('ha-card');
    card.innerHTML = `
      <style>
        :host { display: block; }
        ha-card {
          border-radius: 0; border: none; background: #06070a; color: #fff;
          height: 100%; overflow: hidden;
        }
        /* One surface, not two panes. A single blurred album-art field fills
           the whole screen; the sharp photo sits on it and dissolves to the
           right, so there is no seam between "picture side" and "lyrics side". */
        /* NOT 100vh: the card sits below HA's toolbar, so 100vh pushes the
           bottom of the layout off-screen by exactly the header height and
           silently clips the times row and "up next". */
        .wrap {
          position: relative; overflow: hidden;
          height: calc(100vh - var(--header-height, 56px));
          max-height: calc(100vh - var(--header-height, 56px));
        }
        /* A PAIR, for the same reason .layer and .wash are. This carried
           transition: background-image, which looks like a fade and is not one -
           background-image is not an animatable property, so the declaration did
           nothing and the field cut instantly on every track change. Measured:
           the computed value is already the new URL at 123ms with no
           interpolation. It was invisible in practice, buried under the tint,
           the photo and both wash layers, which is why it survived this long. */
        .field {
          position: absolute; inset: -8%;
          background-size: cover; background-position: center;
          filter: blur(70px) saturate(1.7); transform: scale(1.15);
          opacity: 0; transition: opacity var(--fade) ease-in-out;
        }
        .field.on { opacity: .55; }
        .tint {
          position: absolute; inset: 0; pointer-events: none;
          background:
            radial-gradient(120% 90% at 22% 45%, rgba(0,0,0,0) 0%, rgba(4,5,8,.55) 70%),
            linear-gradient(to top, rgba(4,5,8,.92) 0%, rgba(4,5,8,0) 55%);
        }
        /* The photo used to dissolve into flat black, so the right half of the
           screen lost the record's colour entirely. .wash carries that colour on
           past the photo edge and underneath the lyrics: the same image, blurred
           to mush, masked so it ramps in exactly where the photo starts fading
           (--wash-start = photo_width x fade_start, computed in JS) and then
           holds all the way to the right edge. It sits ABOVE .tint so the colour
           survives, and BELOW .right so that pane still owns text contrast. */
        /* Colour, not crop. .wash can only show whatever part of the image
           happens to land under the strip, and on art with dark edges - or on a
           wide screen, where cover() crops harder - that part is black, so the
           wash died before it reached the lyrics. .washc is the ALBUM ART's
           dominant colour as a flat field, so colour is guaranteed regardless of
           the artwork's composition, its aspect ratio, or the screen's. .wash
           then rides on top of it for variation. Keep the two masks identical. */
        .washc {
          position: absolute; inset: 0;
          background: rgb(var(--wash-rgb, 40 44 52));
          opacity: var(--wash-c-op, 0);
          transition: opacity var(--fade) ease-in-out,
                      background-color var(--fade) ease-in-out;
          -webkit-mask-image: linear-gradient(to right, transparent calc(var(--wash-start) - 8%), #000 calc(var(--wash-start) + 14%), #000 100%);
          mask-image: linear-gradient(to right, transparent calc(var(--wash-start) - 8%), #000 calc(var(--wash-start) + 14%), #000 100%);
        }
        .wash {
          position: absolute; inset: 0;
          /* SMEARED, not just blurred. With background-size:cover this box is
             the full screen while .layer's is only 74% of it, so the same
             picture was being drawn at two different scales side by side - a
             figure at the right of the photo reappeared in the wash, shifted
             and resized. Blur softened it but left the silhouette readable,
             which reads as the person being duplicated.

             1200% width stretches the image to 12x the box, so only ~8% of it
             is visible, pulled across the whole width: a vertical column of the
             picture smeared horizontally. Shapes cannot survive that, but the
             vertical colour structure does, so it still reads as coming from
             the photo. 96% picks that column from the image's right edge -
             where the photo is fading out - so the smear continues the colours
             at the seam instead of introducing new ones. */
          background-size: 1200% 100%;
          /* Default only. The real column is set PER LAYER in _paint, never as
             a shared variable: --wash-col applied to both layers at once, so the
             outgoing layer - still fully visible - snapped sideways the instant
             a crossfade began. That was the hard cut under the lyrics. */
          background-position: 92% center;
          filter: blur(46px) saturate(1.9);
          /* Crossfaded in a pair like .layer, on the SAME var(--fade) clock.
             A straight background-image swap here popped the colour a beat
             before the photo it belongs to had faded in - blurred or not, the
             eye catches the two happening at different times. */
          opacity: 0; transition: opacity var(--fade) ease-in-out;
          -webkit-mask-image: linear-gradient(to right, transparent calc(var(--wash-start) - 8%), #000 calc(var(--wash-start) + 14%), #000 100%);
          mask-image: linear-gradient(to right, transparent calc(var(--wash-start) - 8%), #000 calc(var(--wash-start) + 14%), #000 100%);
        }
        .wash.on { opacity: .42; }
        .layer {
          position: absolute; top: 0; bottom: 0; left: 0; width: var(--photo-w);
          background-size: cover; background-position: center; opacity: 0;
          transition: opacity var(--fade) ease-in-out;
          -webkit-mask-image: linear-gradient(to right, #000 0%, #000 var(--fade-start), transparent 99%);
          mask-image: linear-gradient(to right, #000 0%, #000 var(--fade-start), transparent 99%);
        }
        .layer.on { opacity: 1; }
        /* Bottom padding is tuned so the progress bar lands on the same line as
           the lyrics pane's volume slider, and so the elapsed/duration row
           clears the bottom of the screen - it used to be clipped off. Adjust
           this together with .right's padding-bottom or they drift apart. */
        /* 45px bottom padding puts the progress bar on the same line as the
           lyrics pane's volume slider. That slider sits above the "up next"
           row, which is why this is larger than .right's padding-bottom. */
        .meta { position: absolute; left: 0; bottom: 0; width: 55%;
                padding: 34px 40px var(--meta-pb, 45px);
                z-index: 2; }
        .meta .t { font-size: 2.1rem; font-weight: 700; line-height: 1.15; }
        .meta .a { font-size: 1.15rem; opacity: .85; margin-top: 6px; }
        .meta .al { font-size: .9rem; opacity: .55; margin-top: 2px; }
        /* The visible line stays 3px, but the grab area is 19px — a 3px pointer
           target is unhittable on a phone. The padding supplies that height, so
           margin-top drops by the same amount the padding adds and the line
           lands exactly where it did before. */
        .bar { margin-top: 10px; padding: 8px 0; cursor: pointer; touch-action: none; }
        .bar .rail { height: 3px; border-radius: 2px; background: rgba(255,255,255,.22);
                     position: relative; }
        .bar .fill { height: 100%; width: 0%; background: #fff; border-radius: 2px;
                     position: relative; }
        /* The knob sits at the fill's right edge, so it rides the same width the
           ticker already writes — no second position to keep in sync. */
        .bar .knob {
          position: absolute; right: -6px; top: 50%; width: 12px; height: 12px;
          border-radius: 50%; background: #fff; transform: translateY(-50%) scale(0);
          transition: transform .12s ease; box-shadow: 0 1px 4px rgba(0,0,0,.5);
        }
        .bar:hover .knob, .bar.scrub .knob { transform: translateY(-50%) scale(1); }
        .bar.scrub .rail { background: rgba(255,255,255,.4); }
        .times { display: flex; justify-content: space-between; font-size: .78rem;
                 opacity: .6; margin-top: 6px; }

        /* Lyrics float on the same field — no panel, no edge. */
        .right {
          position: absolute; top: 0; bottom: 0; right: 0; width: 42%;
          z-index: 2; padding: 26px 34px 22px 26px; box-sizing: border-box;
          display: flex; flex-direction: column;
          /* Replaces the scrim that bare-mode removes from the lyrics card. A
             gradient, not a panel: it restores text contrast over busy artwork
               without drawing an edge between the two halves.
             Lowered .82 -> .70 -> .58 as the backdrop got tamer. The lyrics
             card's source warns not to drop ITS scrim below ~.66, but that
             warning is about unmodified, busy artwork; what sits under the text
             here is a uniform horizontal smear plus a flat colour field, and
             white on it measures ~8:1 at the right edge where the text is,
             against a 4.5:1 requirement. The headroom is why this can go lower
             and let the record's colour reach the right-hand edge.
             NEVER use a backtick in here - this whole block is a JS template
             literal and one backtick ends it, killing the card silently. */
          background: linear-gradient(to left,
            rgba(4,5,8,.58) 0%, rgba(4,5,8,.42) 48%, rgba(4,5,8,0) 100%);
        }
        .right lyrics-card { display: block; flex: 1 1 auto; min-height: 0; }

        /* Track change. The lyrics and the title block are INFORMATION, not
           ambient decoration, so they deliberately do NOT ride the artwork's
           2.5s crossfade: 2.5s of half-transparent text is 2.5s you cannot
           read it, and on tracks whose first line lands immediately you would
           be reading through the fade. Quick out, slightly slower back in,
           finished long before the art settles. The out duration lives on the
           .swapping rule and the in duration on the base rule, which is how
           one property gets two speeds. */
        .right lyrics-card,
        .meta .t, .meta .a, .meta .al { transition: opacity .42s ease; }
        /* Two separate states on purpose. The title is known the instant the
           track changes, but the lyrics are a network fetch - measured ~1.4s.
           Tying the title to the lyrics left it blank for that whole time,
           which is worse than the jump it replaced. */
        .wrap.swap-meta .meta .t,
        .wrap.swap-meta .meta .a,
        .wrap.swap-meta .meta .al { opacity: 0; transition-duration: .22s; }
        .wrap.swap-lyrics .right lyrics-card { opacity: 0; transition-duration: .22s; }

        .fs {
          position: absolute; top: 14px; right: 16px; z-index: 3; cursor: pointer;
          --mdc-icon-size: 22px; padding: 8px; border-radius: 50%;
          background: rgba(0,0,0,.35); color: #fff; opacity: .35;
        }
        .fs:hover { opacity: 1; }

        @media (max-width: 900px) {
          /* Stacked: photo across the top fading DOWN, lyrics beneath. */
          .wash.on { opacity: .42; }
        .layer { width: 100%; height: 46%; bottom: auto;
            -webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 60%, transparent 98%);
            mask-image: linear-gradient(to bottom, #000 0%, #000 60%, transparent 98%); }
          .washc, .wash {
            -webkit-mask-image: linear-gradient(to bottom, transparent 20%, #000 46%, #000 100%);
            mask-image: linear-gradient(to bottom, transparent 20%, #000 46%, #000 100%); }
          /* Photo fades downward here, so the smear runs the other way: a
             horizontal ROW of the picture stretched vertically. */
          .wash { background-size: 100% 1200%; background-position: center 96%; }
          .meta { position: static; width: auto; padding: 40vh 22px 0; }
          .right { position: static; width: auto; padding: 6px 16px 16px;
                   height: 46vh; }
          .meta .t { font-size: 1.5rem; }
        }
      </style>
      <div class="wrap" id="wrap">
        <div class="field" id="fieldA"></div>
        <div class="field" id="fieldB"></div>
        <div class="layer" id="imgA"></div>
        <div class="layer" id="imgB"></div>
        <div class="tint"></div>
        <div class="washc" id="washc"></div>
        <div class="wash" id="washA"></div>
        <div class="wash" id="washB"></div>
        <div class="meta">
          <div class="t" id="t"></div>
          <div class="a" id="a"></div>
          <div class="al" id="al"></div>
          <div class="bar" id="bar">
            <div class="rail"><div class="fill" id="fill"><div class="knob"></div></div></div>
          </div>
          <div class="times"><span id="now">0:00</span><span id="end">0:00</span></div>
        </div>
        <div class="right" id="right"></div>
        <ha-icon class="fs" id="fs" icon="mdi:fullscreen" title="Full screen"></ha-icon>
      </div>
    `;
    this.shadowRoot.appendChild(card);
    this._root = card;
    card.style.setProperty('--fade', this._config.fade_seconds + 's');
    card.style.setProperty('--photo-w', this._config.photo_width + '%');
    card.style.setProperty('--fade-start', this._config.fade_start + '%');
    // The photo's mask is in ITS own coordinates; the wash spans the whole
    // screen, so its ramp has to be converted: photo_width x fade_start.
    card.style.setProperty(
      '--wash-start',
      (this._config.photo_width * this._config.fade_start) / 100 + '%'
    );

    // Do NOT test customElements.get() once and give up — resource load order
    // is not guaranteed, and if lyrics-card has not registered yet the pane
    // silently never appears. Wait for it instead.
    if (this._config.show_lyrics) {
      if (customElements.get('lyrics-card')) this._attachLyrics(card);
      else
        customElements
          .whenDefined('lyrics-card')
          .then(() => this._attachLyrics(card))
          .catch(() => {});
    }

    card.querySelector('#fs').addEventListener('click', () => {
      const el = card.querySelector('#wrap');
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
    });

    this._attachScrub(card);

    // The progress bar runs on the browser clock — HA only pushes a new
    // position on play/pause/seek.
    clearInterval(this._posTimer);
    this._posTimer = setInterval(() => this._tick(), 1000);
  }

  /* ---------- drag to seek ----------
     Pointer events, not mouse events, so one code path covers mouse, touch and
     pen. setPointerCapture is what makes a drag that leaves the bar keep
     tracking instead of freezing where it left. */
  _attachScrub(card) {
    const bar = card.querySelector('#bar');
    if (!bar) return;
    this._scrub = null;
    this._seekHold = null;

    const frac = (ev) => {
      const r = bar.getBoundingClientRect();
      return Math.min(Math.max((ev.clientX - r.left) / r.width, 0), 1);
    };

    bar.addEventListener('pointerdown', (ev) => {
      const s = this._state();
      // Nothing to seek in: no duration, or a player that cannot seek.
      if (!s || !this._duration(s) || !this._canSeek(s)) return;
      ev.preventDefault();
      bar.setPointerCapture(ev.pointerId);
      bar.classList.add('scrub');
      this._scrub = frac(ev);
      this._tick();
    });

    bar.addEventListener('pointermove', (ev) => {
      if (this._scrub === null) return;
      this._scrub = frac(ev);
      this._tick();
    });

    const finish = (ev) => {
      if (this._scrub === null) return;
      const s = this._state();
      const target = this._scrub * ((s && this._duration(s)) || 0);
      this._scrub = null;
      bar.classList.remove('scrub');
      if (bar.hasPointerCapture && bar.hasPointerCapture(ev.pointerId))
        bar.releasePointerCapture(ev.pointerId);
      this._seek(target);
    };
    bar.addEventListener('pointerup', finish);
    bar.addEventListener('pointercancel', () => {
      this._scrub = null;
      bar.classList.remove('scrub');
      this._tick();
    });
  }

  // SUPPORT_SEEK is bit 1 of supported_features. Chromecast, Music Assistant
  // and SpotifyPlus all set it; the older cast entities do not.
  _canSeek(s) {
    return !!(s && s.attributes && s.attributes.supported_features & 2);
  }

  _seek(seconds) {
    const id = this._pickEntity();
    if (!id || !this._hass || !isFinite(seconds)) return;
    // media_player.media_seek works for every player this card can land on,
    // including SpotifyPlus, so there is no per-integration branch here.
    this._seekHold = { pos: seconds, at: Date.now() };
    this._tick();
    this._hass
      .callService('media_player', 'media_seek', {
        entity_id: id,
        seek_position: Math.round(seconds),
      })
      .catch(() => {
        this._seekHold = null;
        this._tick();
      });
  }

  /* ---------- wash colour ---------- */

  /* The dominant colour of the album art, so the wash under the lyrics does not
     depend on which slice of which image the mask happens to sit over.
     Weighted toward SATURATED, MID-luminance pixels: a plain average of a cover
     that is mostly black returns black, which is the bug this replaces. Needs
     crossOrigin - i.scdn.co and TheAudioDB both send permissive CORS, but a host
     that does not taints the canvas, so every failure falls back to no colour
     layer at all rather than to a wrong one. */
  async _washColor(url) {
    if (!url) return null;
    this._washCache = this._washCache || new Map();
    if (this._washCache.has(url)) return this._washCache.get(url);
    let rgb = null;
    let col = 92;
    try {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.src = url;
      await img.decode();
      const N = 32;
      const cv = document.createElement('canvas');
      cv.width = N;
      cv.height = N;
      const cx = cv.getContext('2d');
      cx.drawImage(img, 0, 0, N, N);
      const d = cx.getImageData(0, 0, N, N).data;
      let r = 0, g = 0, b = 0, w = 0;
      for (let i = 0; i < d.length; i += 4) {
        const R = d[i], G = d[i + 1], B = d[i + 2];
        const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
        const sat = mx ? (mx - mn) / mx : 0;
        const lum = (R + G + B) / 3;
        const k = sat * (Math.min(lum, 255 - lum) / 128);
        r += R * k; g += G * k; b += B * k; w += k;
      }
      // A genuinely colourless cover (pure greyscale) gets no wash colour -
      // tinting it would invent a hue the record does not have.
      if (w > 0.5) rgb = [Math.round(r / w), Math.round(g / w), Math.round(b / w)];

      /* Which column to smear. A fixed 96% assumed the right edge carries the
         record's colour; plenty of artwork has a dead margin there (the
         Radiohead lettering art is flat rgb(19,19,19) across its right 20%), and
         smearing that is smearing black - the wash then died before it got
         under the lyrics. So score every column the same way the dominant
         colour is scored and take the best one, searching only the right half so
         the smear still belongs to the edge the photo is fading out on, with a
         mild rightward bias to break ties toward the seam. */
      let best = 0.92, bestScore = -1;
      for (let cx = Math.floor(N * 0.45); cx < N; cx++) {
        let s = 0;
        for (let y = 0; y < N; y++) {
          const i = (y * N + cx) * 4;
          const R = d[i], G = d[i + 1], B = d[i + 2];
          const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
          const sat = mx ? (mx - mn) / mx : 0;
          const lum = (R + G + B) / 3;
          s += sat * (Math.min(lum, 255 - lum) / 128);
        }
        const frac = cx / (N - 1);
        const score = s * (0.72 + 0.28 * frac);
        if (score > bestScore) { bestScore = score; best = frac; }
      }
      col = Math.round(best * 100);
    } catch (e) {
      rgb = null;
    }
    const out = rgb ? { rgb, col } : null;
    this._washCache.set(url, out);
    return out;
  }

  /* Follows the SLIDE that is actually on screen, not the album art - the
     slideshow spends most of its time on artist photos and fanart, and washing
     the lyrics in the album's colour while a different picture is showing reads
     as a mismatch. The album art is the fallback, because it is the one image
     that is always present and always readable: TheAudioDB's image CDN (r2.)
     sends no CORS header even though their API does, so fanart taints the
     canvas and returns null. */
  /* Synchronous on purpose: _paint cannot await, and the warm-up in _loadImages
     has normally cached every slide long before it is shown. An uncached slide
     (TheAudioDB taints the canvas, so those never cache) simply keeps the 92%
     default for that showing rather than being corrected mid-fade - correcting
     a layer that is already on screen is the pop this whole change removes. */
  _washColOf(url) {
    const c = this._washCache && this._washCache.get(url);
    return (c && c.col != null ? c.col : 92) + '% center';
  }

  async _applyWash() {
    const card = this._root;
    if (!card) return;
    const url = this._images[this._idx];
    const own = await this._washColor(url);
    const res = own || (await this._washColor(this._artUrl));
    // Ignore a result that landed after the slideshow already moved on.
    if (url !== this._images[this._idx]) return;
    if (!res) {
      card.style.setProperty('--wash-c-op', '0');
      return;
    }
    // The column is NOT set here any more - see _washColOf. This runs after an
    // await, so by now the crossfade is under way and the layers are visible.
    card.style.setProperty('--wash-rgb', res.rgb.join(' '));
    card.style.setProperty('--wash-c-op', '0.62');
  }

  /* ---------- keep the two thin lines on one line ---------- */

  /* The progress line and the lyrics pane's volume slider have to share a
     baseline - a mismatch here reads as a mistake, not a style. This used to be
     two hand-tuned paddings (45px vs 22px) and it drifted twice, because where
     the volume row lands is decided inside the LYRICS card: whether its
     up-next row rendered, its font metrics, the viewport. Guessing cannot
     survive that, so measure instead. Moving .meta's bottom padding by d moves
     the rail by exactly d, so a single pass converges - no loop. The 0.5px
     deadband is what stops subpixel noise oscillating it, and the clamp stops a
     bad measurement (mid-transition, pane not laid out) throwing the bar off
     screen. */
  /* ---------- track change ---------- */

  /* Fades the lyrics pane and the title block through a track change.
     The lyrics fade back in when the new ones actually ARRIVE, not on a timer:
     LRCLIB is a network round trip, so a fixed delay fades in on an empty pane
     and then jumps a second time when they land.
     childList ONLY - the lyrics card toggles a class on the active line every
     few seconds, and observing attributes would re-fire this continuously. */
  _beginSwap(applyText) {
    const wrap = this._root && this._root.querySelector('#wrap');
    if (!wrap) {
      if (applyText) applyText();
      return;
    }
    const OUT = 220;
    // A skipped track mid-swap must not let the older swap finish over it.
    const token = (this._swapToken = (this._swapToken || 0) + 1);
    clearTimeout(this._swapText);
    clearTimeout(this._swapCeiling);
    this._stopSwapObs();

    wrap.classList.add('swap-meta');
    wrap.classList.add('swap-lyrics');
    // The title is written the moment it is invisible and brought straight
    // back - it does not wait on the lyrics fetch.
    this._swapText = setTimeout(() => {
      if (token !== this._swapToken) return;
      if (applyText) applyText();
      wrap.classList.remove('swap-meta');
    }, OUT);

    const done = () => {
      if (token !== this._swapToken) return;
      clearTimeout(this._swapCeiling);
      this._stopSwapObs();
      wrap.classList.remove('swap-lyrics');
      this._queueAlign(); // the up-next row may have changed height
    };

    const sc =
      this._lyrics &&
      this._lyrics.shadowRoot &&
      this._lyrics.shadowRoot.querySelector('.scroll');
    if (sc && window.MutationObserver) {
      this._swapObs = new MutationObserver(() => setTimeout(done, OUT));
      this._swapObs.observe(sc, { childList: true });
    }
    // A track with no lyrics at all never mutates, and the pane must not sit
    // blank waiting for something that is not coming.
    this._swapCeiling = setTimeout(done, 1600);
  }

  _stopSwapObs() {
    if (this._swapObs) {
      this._swapObs.disconnect();
      this._swapObs = null;
    }
  }

  _alignBars() {
    const card = this._root;
    const ly = this._lyrics;
    if (!card || !ly || !ly.shadowRoot) return;
    const rail = card.querySelector('.bar .rail');
    const meta = card.querySelector('.meta');
    const vol = ly.shadowRoot.querySelector('.vol');
    if (!rail || !meta || !vol) return;
    const r = rail.getBoundingClientRect();
    const v = vol.getBoundingClientRect();
    if (!r.height || !v.height) return; // not laid out yet
    const delta = (v.top + v.bottom) / 2 - (r.top + r.bottom) / 2;
    if (Math.abs(delta) < 0.5) return;
    const cur = parseFloat(getComputedStyle(meta).paddingBottom) || 45;
    const next = Math.min(90, Math.max(8, cur - delta));
    card.style.setProperty('--meta-pb', next.toFixed(1) + 'px');
  }

  // Coalesced to one measurement per frame: _sync runs on every hass update.
  _queueAlign() {
    if (this._alignQueued) return;
    this._alignQueued = true;
    requestAnimationFrame(() => {
      this._alignQueued = false;
      this._alignBars();
    });
  }

  _attachLyrics(card) {
    const host = card.querySelector('#right');
    if (!host || this._lyrics) return;
    {
      const ly = document.createElement('lyrics-card');
      // bare: no card background, no header, no blurred art of its own — this
      // screen already provides all three, and a second blurred field is
      // exactly what made it look like two cards pushed together.
      ly.setConfig({
        show_playlists: false,
        show_queue: true,
        show_fullscreen: false,
        bare: true,
        show_source: false, // the volume slider takes that slot here
        no_wrap: true, // long lines shrink to fit rather than wrapping
      });
      // Hide the lyrics scrollbar WITHOUT disabling scrolling: the container
      // keeps overflow:auto, so the wheel, trackpad and touch all still work -
      // only the indicator goes. This is a page left running on a screen; a
      // scrollbar parked next to the artwork is the one bit of browser
      // furniture on it. scrollbar-width covers Firefox and current Chromium,
      // the ::-webkit- rule covers the old WebKit on the LG TV.
      let css =
        '.scroll{scrollbar-width:none;-ms-overflow-style:none;}' +
        '.scroll::-webkit-scrollbar{width:0;height:0;display:none;}';
      if (this._config.lyrics_align === 'right') {
        // The lyrics card grows the active line from its LEFT edge and nudges
        // it +4px. Mirror both, or the highlighted line drifts toward the photo
        // and appears to grow from the wrong side.
        css +=
          '.ln{text-align:right;transform-origin:right center;}' +
          '.ln.on{transform:translateX(-4px);}' +
          '.foot,.q{text-align:right;justify-content:flex-end;}';
      }
      {
        const s = document.createElement('style');
        s.textContent = css;
        ly.shadowRoot ? ly.shadowRoot.appendChild(s) : ly.appendChild(s);
      }
      host.appendChild(ly);
      this._lyrics = ly;
      // It may have missed the hass updates that fired while it was waiting to
      // be defined, so hand it the current one immediately.
      if (this._hass) ly.hass = this._hass;
      // Once on the next frame, and again once its lyrics and up-next row have
      // actually rendered - the first pass measures a pane that is still empty.
      this._queueAlign();
      setTimeout(() => this._queueAlign(), 700);
    }
  }
}

customElements.define('now-playing-card', NowPlayingCard);
window.customCards = window.customCards || [];
window.customCards.push({
  type: 'now-playing-card',
  name: 'Now Playing Card',
  description: 'Full-screen album art, band photography and synced lyrics.',
});
