/*
 * lyrics-card.js  —  time-synced lyrics for whatever is actually playing.
 *
 * Source of truth is sensor.active_media_player (falling back to the active
 * speaker group, then SpotifyPlus, then the official Spotify entity), because
 * media_player.home_spotifyplus sits detached whenever playback was started
 * from the phone.
 *
 * Lyrics come from LRCLIB (free, keyless, permissive CORS). Timing runs on the
 * browser clock, seeded from media_position + media_position_updated_at — HA
 * only pushes a new position on play/pause/seek, so a state-driven highlight
 * would lurch a whole line behind.
 *
 * The "up next" section uses spotifyplus.get_player_queue_info and simply does
 * not render when SpotifyPlus is detached.
 */

const PLAYING = ['playing', 'paused', 'buffering'];
const LRCLIB = 'https://lrclib.net/api';

class LyricsCard extends HTMLElement {
  setConfig(config) {
    this._config = Object.assign(
      {
        source_sensor: 'sensor.active_media_player',
        group_sensor: 'sensor.active_speaker_group',
        spotifyplus: 'media_player.home_spotifyplus',
        fallback: 'media_player.spotify_CHANGEME',
        show_queue: true,
        show_playlists: true,
        secondary_source: true,
        // Jump to the full-screen Now Playing view. Set show_fullscreen:false
        // when this card is embedded INSIDE that view, where the button would
        // just point at the page you are already on.
        show_fullscreen: true,
        full_screen_path: '/lovelace/nowplaying',
        bare: false,
        show_volume: true,
        show_source: true,
        // Keep every lyric on ONE line, shrinking it to fit rather than
        // wrapping. The active line jumps to 1.48rem, and a long line wrapping
        // to two shoves the whole column around — very distracting on a screen
        // you leave running. Off by default; the Music page tolerates wrapping.
        no_wrap: false,
        // The Spotify pre-warm script holds the cast group silent for 60s by
        // pausing anything that plays. Pressing play here must kill it first or
        // the music stops again a second later — see spotify-browser-card.js.
        prewarm_script: '', // optional, see README
        prewarm_abort: '',
        prewarm_cast: '',
        prewarm_volume: '',
      },
      config || {}
    );
    this._cache = new Map();
    this._offset = 0;
    this._trackKey = null;
    this._lines = null;
    this._active = -1;
    this._build();
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._root) return;
    const entity = this._pickEntity();
    if (entity !== this._entity) {
      this._entity = entity;
      this._active = -1;
    }
    this._syncTrack();
    this._renderPlayPause();
    this._renderVolume();
  }

  getCardSize() {
    return 12;
  }

  connectedCallback() {
    // Browser clock, not HA state changes. 4 Hz is plenty for line-level sync
    // and cheap enough to leave running while the popup is open.
    this._timer = setInterval(() => this._tick(), 250);
  }

  disconnectedCallback() {
    clearInterval(this._timer);
  }

  /* ---------------------------------------------------------------- source */

  _pickEntity() {
    const h = this._hass;
    const c = this._config;
    if (!h) return null;

    const candidates = [];
    const push = (id) => {
      if (id && h.states[id] && !candidates.includes(id)) candidates.push(id);
    };

    const src = h.states[c.source_sensor];
    if (src) push(src.state);
    const grp = h.states[c.group_sensor];
    if (grp) push(grp.state);
    push(c.spotifyplus);
    push(c.fallback);

    // Prefer something actually playing and carrying metadata.
    for (const id of candidates) {
      const s = h.states[id];
      if (PLAYING.includes(s.state) && s.attributes.media_title) return id;
    }
    for (const id of candidates) {
      if (h.states[id].attributes.media_title) return id;
    }
    return null;
  }

  _attrs() {
    const s = this._entity && this._hass.states[this._entity];
    return s ? s.attributes : {};
  }

  _position() {
    const s = this._entity && this._hass.states[this._entity];
    if (!s) return 0;
    const a = s.attributes;
    if (a.media_position == null) return 0;
    const dur = a.media_duration || 0;

    let p = a.media_position;
    // Music Assistant can briefly report the PREVIOUS track's position across a
    // track change (observed 190s against a 174s duration). Treat an
    // out-of-range anchor as stale rather than trusting it.
    if (dur && p > dur + 1) p = 0;

    if (s.state === 'playing' && a.media_position_updated_at) {
      p += (Date.now() - Date.parse(a.media_position_updated_at)) / 1000;
    }
    if (dur && p > dur) p = dur;
    return Math.max(0, p + this._offset);
  }

  /* ---------------------------------------------------------------- lyrics */

  // Deliberately duration-free. The queue reports duration_ms (221946 -> 222s)
  // while the player reports 221s, so a duration in the key made every
  // prefetched entry miss by one second.
  _key(artist, title) {
    return [(artist || '').toLowerCase().trim(), (title || '').toLowerCase().trim()].join('|');
  }

  _syncTrack() {
    const a = this._attrs();
    if (!a.media_title) {
      this._trackKey = null;
      this._lines = null;
      this._renderIdle('Nothing playing');
      return;
    }
    const key = this._key(a.media_artist, a.media_title);
    if (key === this._trackKey) {
      this._renderHeader();
      return;
    }
    // A track CHANGE (as opposed to the card first loading) is the case where
    // the position anchor lies: Music Assistant reports the previous track's
    // position for a beat, which used to highlight a line near the end and
    // scroll there before snapping back. Hold at the top until a fresh anchor
    // lands. On first load the anchor is old but valid, so trust it and scroll
    // to wherever the song actually is.
    this._wasTrackChange = this._trackKey !== null;
    this._trackChangedAt = Date.now();
    this._trackKey = key;
    this._lines = null;
    this._active = -1;
    this._offset = 0;
    this._renderHeader();
    this._renderIdle('Looking up lyrics…');
    this._load(a.media_artist, a.media_title, a.media_duration, key);
    if (this._config.show_queue) this._loadQueue();
  }

  // Words that mark a title/artist suffix as packaging rather than identity.
  // Used only to decide whether a trailing "- ..." or a "(...)" is safe to drop.
  _noise(s) {
    return /\b(feat\.?|ft\.?|featuring|with|remaster(ed)?|re-?master|live|acoustic|unplugged|version|edit|mix|remix|deluxe|mono|stereo|bonus|explicit|clean|anniversary|demo|reissue|radio|single|expanded|remastered)\b/i.test(
      s
    );
  }

  _titleVariants(title) {
    const t = (title || '').trim();
    const out = [t];
    // "Song - 2011 Remaster" -> "Song"   (only when the tail looks like packaging)
    const dashed = t.replace(/\s+-\s+([^-]*)$/, (m) => (this._noise(m) ? '' : m)).trim();
    if (dashed && dashed !== t) out.push(dashed);
    // "Song (feat. X)" / "Song [Live]" -> "Song"
    const base = (dashed || t).replace(/\s*[([][^)\]]*[)\]]/g, (m) => (this._noise(m) ? '' : m)).trim();
    if (base && out.indexOf(base) === -1) out.push(base);
    return out.filter(Boolean);
  }

  _artistVariants(artist) {
    const a = (artist || '').trim();
    const out = [a];
    // Spotify joins collaborators; LRCLIB usually files under the lead artist.
    const primary = a.split(/\s*(?:,|&|feat\.?|ft\.?|featuring|with|\bx\b|vs\.?)\s*/i)[0].trim();
    if (primary && primary !== a) out.push(primary);
    return out.filter(Boolean);
  }

  // Exact pair first, then progressively looser ones. Capped so a miss costs a
  // bounded number of requests against a free API.
  _candidates(artist, title) {
    const titles = this._titleVariants(title);
    const artists = this._artistVariants(artist);
    const seen = new Set();
    const out = [];
    titles.forEach((t) =>
      artists.forEach((a) => {
        const k = a + '|' + t;
        if (!seen.has(k)) {
          seen.add(k);
          out.push({ artist: a, title: t });
        }
      })
    );
    return out.slice(0, 4);
  }

  // NOTE: album_name is intentionally never sent. It pins LRCLIB to an
  // album-specific record, and those are frequently plain-text-only even when a
  // synced version of the same track exists (verified: "Let Loose" returns a
  // plain-only record with the album, a synced one without).
  async _fetchLyrics(artist, title, duration) {
    const near = (x) => (duration ? Math.abs((x.duration || 0) - duration) : 0);
    let plainFallback = null;

    for (const c of this._candidates(artist, title)) {
      const direct = await this._getJSON(
        LRCLIB +
          '/get?' +
          new URLSearchParams(
            Object.assign(
              { artist_name: c.artist, track_name: c.title },
              duration ? { duration: Math.round(duration) } : {}
            )
          ).toString()
      );
      if (direct && direct.syncedLyrics) return direct;
      if (direct && !plainFallback) plainFallback = direct;

      // Search still constrained by artist AND track: a title-only search
      // returns unrelated songs that merely share a name, and showing the
      // wrong song's lyrics is far worse than showing none.
      const list = await this._getJSON(
        LRCLIB +
          '/search?' +
          new URLSearchParams({ artist_name: c.artist, track_name: c.title }).toString()
      );
      if (Array.isArray(list) && list.length) {
        const ranked = list
          .slice()
          .sort((x, y) => (!!y.syncedLyrics - !!x.syncedLyrics) || near(x) - near(y));
        if (ranked[0] && ranked[0].syncedLyrics) return ranked[0];
        if (ranked[0] && !plainFallback) plainFallback = ranked[0];
      }
    }

    // Last resort: lyrics.ovh. Plain text only and a thinner catalogue than
    // LRCLIB, so it is never consulted while LRCLIB has anything at all — it
    // exists purely to catch tracks LRCLIB has never heard of. Verified to
    // allow cross-origin requests from this origin.
    if (this._config.secondary_source && !plainFallback) {
      for (const c of this._candidates(artist, title).slice(0, 2)) {
        const j = await this._getJSON(
          'https://api.lyrics.ovh/v1/' +
            encodeURIComponent(c.artist) +
            '/' +
            encodeURIComponent(c.title),
          6000
        );
        if (j && j.lyrics && j.lyrics.trim()) {
          return { plainLyrics: j.lyrics.trim(), __source: 'lyrics.ovh' };
        }
      }
    }
    return plainFallback;
  }

  async _getJSON(url, timeoutMs) {
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), timeoutMs || 8000) : null;
    try {
      const r = await fetch(url, ac ? { signal: ac.signal } : undefined);
      return r.ok ? await r.json() : null;
    } catch (e) {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async _load(artist, title, duration, key) {
    if (this._cache.has(key)) {
      this._apply(this._cache.get(key), key);
      return;
    }
    const data = await this._fetchLyrics(artist, title, duration);
    const parsed = this._normalise(data);
    this._cache.set(key, parsed);
    this._apply(parsed, key);
  }

  _normalise(data) {
    if (!data) return { kind: 'none' };
    const src = data.__source || 'LRCLIB';
    if (data.instrumental) return { kind: 'instrumental', src };
    if (data.syncedLyrics) {
      const lines = this._parseSynced(data.syncedLyrics);
      if (lines.length) return { kind: 'synced', lines, src };
    }
    if (data.plainLyrics) {
      return {
        kind: 'plain',
        src,
        lines: data.plainLyrics.split('\n').map((text) => ({ t: null, text })),
      };
    }
    return { kind: 'none' };
  }

  _parseSynced(raw) {
    const out = [];
    const stamp = /\[(\d+):(\d+(?:[.:]\d+)?)\]/g;
    raw.split('\n').forEach((line) => {
      const marks = [...line.matchAll(stamp)];
      if (!marks.length) return;
      const text = line.replace(stamp, '').trim();
      marks.forEach((m) => {
        out.push({ t: parseInt(m[1], 10) * 60 + parseFloat(m[2].replace(':', '.')), text });
      });
    });
    out.sort((a, b) => a.t - b.t);
    return out;
  }

  _apply(parsed, key) {
    if (key !== this._trackKey) return; // track changed while fetching
    this._lines = parsed;
    this._renderLines();
  }

  /* ----------------------------------------------------------------- queue */

  async _loadQueue() {
    const sp = this._hass.states[this._config.spotifyplus];
    if (!sp || !PLAYING.includes(sp.state)) {
      this._queueEl.innerHTML = '';
      return;
    }
    try {
      const r = await this._hass.callWS({
        type: 'call_service',
        domain: 'spotifyplus',
        service: 'get_player_queue_info',
        service_data: { entity_id: this._config.spotifyplus },
        return_response: true,
      });
      const res = (r && r.response) || r;
      const queue = (res && res.result && res.result.queue) || [];
      const next = queue[0];
      if (!next) {
        this._queueEl.innerHTML = '';
        return;
      }
      const artist = (next.artists || []).map((x) => x.name).join(', ');
      const dur = next.duration_ms ? next.duration_ms / 1000 : null;
      this._queueEl.innerHTML =
        '<span class="lbl">Up next</span> <span class="nx"></span>';
      this._queueEl.querySelector('.nx').textContent =
        next.name + (artist ? ' — ' + artist : '');

      // Warm the cache so the next track renders instantly.
      const key = this._key(artist, next.name);
      if (!this._cache.has(key)) {
        const data = await this._fetchLyrics(artist, next.name, dur);
        this._cache.set(key, this._normalise(data));
      }
    } catch (e) {
      this._queueEl.innerHTML = '';
    }
  }

  /* ---------------------------------------------------------------- render */

  _build() {
    this._root = this.attachShadow({ mode: 'open' });
    this._root.innerHTML = [
      '<style>',
      ':host{display:block;}',
      // Blurred album art behind a theme-coloured scrim: modern, and it keeps
      // the text contrast predictable instead of depending on the artwork.
      'ha-card{position:relative;overflow:hidden;border-radius:18px;padding:0;display:flex;}',
      '.bg{position:absolute;inset:0;background-size:cover;background-position:center;filter:blur(34px) saturate(1.5);transform:scale(1.3);opacity:.8;}',
      // Scrim lightened from .82 so the artwork actually reads through it. This
      // is the direct trade against lyric contrast — do not drop it much below
      // .66 or the dim (non-active) lines start to wash out over busy covers.
      '.scrim{position:absolute;inset:0;background:var(--card-background-color);opacity:.68;}',
      '.fg{position:relative;z-index:1;display:flex;flex-direction:column;gap:12px;padding:18px 20px 14px;width:100%;max-height:80vh;box-sizing:border-box;}',
      '.hdr{display:flex;gap:14px;align-items:center;flex:0 0 auto;}',
      '.art{width:66px;height:66px;border-radius:12px;object-fit:cover;background:var(--secondary-background-color);flex:0 0 auto;box-shadow:0 4px 16px rgba(0,0,0,.35);}',
      '.meta{min-width:0;flex:1 1 auto;}',
      '.ttl{font-size:1.3rem;font-weight:700;letter-spacing:-.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.art-name{font-size:.98rem;opacity:.72;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px;}',
      // overflow-x hidden: the active line's translateX would otherwise push a
      // horizontal scrollbar across the bottom of the popup.
      '.scroll{overflow-y:auto;overflow-x:hidden;flex:1 1 auto;min-height:140px;scrollbar-width:thin;}',
      // Larger, heavier, and much closer to full contrast than the old 0.42.
      // Sized between the original 1.02rem and the 1.34rem trial; line padding
      // halved from 10px to tighten the block without losing the bold weight.
      // font-size is in the transition so the active line GROWS into place
      // rather than snapping. Eased out so it settles rather than arriving flat.
      '.ln{padding:5px 6px;font-size:1.18rem;line-height:1.36;font-weight:600;color:var(--primary-text-color);opacity:.66;transform-origin:left center;transition:opacity .3s,color .3s,transform .35s cubic-bezier(.2,.7,.3,1),font-size .35s cubic-bezier(.2,.7,.3,1);cursor:pointer;overflow-wrap:break-word;}',
      // ~25% jump. A 13% jump (1.18 -> 1.34rem) measured correctly but was
      // invisible next to the bold weight and colour change already in play.
      '.ln.on{opacity:1;color:var(--primary-color);font-weight:800;font-size:1.48rem;transform:translateX(4px);}',
      '.ln.plain{opacity:.82;cursor:default;}',
      '.msg{opacity:.7;padding:20px 6px;font-size:1.05rem;}',
      '.foot{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;flex:0 0 auto;border-top:1px solid var(--divider-color);padding-top:10px;}',
      '.ctl{display:flex;gap:6px;align-items:center;flex-wrap:wrap;justify-content:flex-end;}',
      '.btn{cursor:pointer;border:none;background:var(--secondary-background-color);color:var(--primary-text-color);border-radius:999px;padding:9px 15px;font-size:.92rem;font-weight:600;display:inline-flex;align-items:center;gap:4px;}',
      '.btn:hover{background:var(--divider-color);}',
      '.btn:disabled{opacity:.32;cursor:default;}',
      '.ico{padding:8px 11px;--mdc-icon-size:21px;}',
      // Default placement: its own full-width row UNDER the buttons, which is
      // what order:3 + flex-basis:100% buys inside the wrapping .foot.
      '.volwrap{display:flex;align-items:center;gap:10px;order:3;flex:1 1 100%;padding-top:4px;}',
      '.volico{--mdc-icon-size:20px;opacity:.7;flex:0 0 auto;cursor:pointer;border-radius:50%;padding:2px;}',
      '.volico:hover{opacity:1;background:var(--secondary-background-color);}',
      '.volico[data-muted]{opacity:1;color:var(--error-color);}',
      '.vol{flex:1 1 auto;-webkit-appearance:none;appearance:none;height:4px;border-radius:2px;background:var(--divider-color);outline:none;cursor:pointer;}',
      '.vol::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:15px;height:15px;border-radius:50%;background:var(--primary-color);cursor:pointer;border:none;}',
      '.vol::-moz-range-thumb{width:15px;height:15px;border-radius:50%;background:var(--primary-color);cursor:pointer;border:none;}',
      '.srcnote{font-size:.8rem;opacity:.62;}',
      '.q{flex:0 0 auto;font-size:.88rem;opacity:.72;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.q .lbl{text-transform:uppercase;letter-spacing:.06em;opacity:.7;margin-right:6px;}',
      '</style>',
      '<ha-card>',
      '  <div class="bg"></div>',
      '  <div class="scrim"></div>',
      '  <div class="fg">',
      '    <div class="hdr">',
      '      <img class="art" />',
      '      <div class="meta"><div class="ttl"></div><div class="art-name"></div></div>',
      '    </div>',
      '    <div class="scroll"></div>',
      '    <div class="foot">',
      '      <div class="srcnote"></div>',
      '      <div class="volwrap">',
      '        <ha-icon class="volico" icon="mdi:volume-medium"></ha-icon>',
      '        <input class="vol" type="range" min="0" max="100" step="1" value="0">',
      '      </div>',
      '      <div class="ctl">',
      '        <button class="btn ico prev" title="Restart track (press again for previous)"><ha-icon icon="mdi:skip-previous"></ha-icon></button>',
      '        <button class="btn ico play" title="Play / pause"><ha-icon icon="mdi:play"></ha-icon></button>',
      '        <button class="btn ico next" title="Next track"><ha-icon icon="mdi:skip-next"></ha-icon></button>',
      '        <button class="btn ico fs" title="Full screen"><ha-icon icon="mdi:arrow-expand-all"></ha-icon></button>',
      '        <button class="btn pl">Player</button>',
      '      </div>',
      '    </div>',
      '    <div class="q"></div>',
      '  </div>',
      '</ha-card>',
    ].join('\n');

    // "bare" strips this card down to just the lyrics so it can sit ON another
    // surface — no card background, no blurred art of its own, no header. The
    // Now Playing screen supplies all of that, and two competing blurred
    // backgrounds read as two cards shoved together.
    if (this._config.bare) {
      const s = document.createElement('style');
      s.textContent = [
        'ha-card{background:transparent!important;border:none!important;',
        'box-shadow:none!important;border-radius:0!important;height:100%;}',
        '.bg,.scrim,.hdr{display:none!important;}',
        '.fg{max-height:none;height:100%;padding:0 8px 0 0;gap:10px;}',
        // No divider on the Now Playing screen - the whole point there is that
        // nothing looks like a separate panel, and a rule across the bottom of
        // the lyrics reads as an edge.
        '.foot{border-top:none;padding-top:0;}',
        // On Now Playing the slider takes the retired "via LRCLIB" slot: inline
        // to the LEFT of the buttons rather than on its own row.
        '.volwrap{order:0;flex:1 1 auto;min-width:120px;padding-top:0;}',
        '.volico{color:#fff;}',
        '.vol{background:rgba(255,255,255,.25);}',
        '.btn{background:rgba(255,255,255,.10);color:#fff;}',
        '.scroll{min-height:0;}',
      ].join('');
      this._root.appendChild(s);
    }

    if (this._config.no_wrap) {
      const s = document.createElement('style');
      // overflow-wrap:normal undoes the break-word the base .ln sets, or a long
      // word would still break the line despite nowrap.
      s.textContent = '.ln{white-space:nowrap;overflow-wrap:normal;}';
      this._root.appendChild(s);
    }

    this._artEl = this._root.querySelector('.art');
    this._titleEl = this._root.querySelector('.ttl');
    this._artistEl = this._root.querySelector('.art-name');
    this._scrollEl = this._root.querySelector('.scroll');
    this._srcEl = this._root.querySelector('.srcnote');
    this._queueEl = this._root.querySelector('.q');
    this._plEl = this._root.querySelector('.pl');
    this._bgEl = this._root.querySelector('.bg');
    this._prevEl = this._root.querySelector('.prev');
    this._nextEl = this._root.querySelector('.next');
    this._playEl = this._root.querySelector('.play');
    this._volEl = this._root.querySelector('.vol');
    this._volWrap = this._root.querySelector('.volwrap');
    if (!this._config.show_volume) this._volWrap.style.display = 'none';
    else {
      // Track drag state: without this, an incoming state update would yank the
      // thumb back under the finger mid-drag.
      const commit = () => {
        const id = this._transportEntity();
        if (id)
          this._hass.callService('media_player', 'volume_set', {
            entity_id: id,
            volume_level: Number(this._volEl.value) / 100,
          });
      };
      this._volEl.addEventListener('input', () => {
        this._volDragging = true;
        this._renderVolIcon(Number(this._volEl.value) / 100);
      });
      this._volEl.addEventListener('change', () => {
        commit();
        // Let HA catch up before trusting its value again.
        setTimeout(() => (this._volDragging = false), 2000);
      });
      this._volWrap.querySelector('.volico').addEventListener('click', () => {
        const id = this._transportEntity();
        if (!id) return;
        this._hass.callService('media_player', 'volume_mute', {
          entity_id: id,
          is_volume_muted: !this._isMuted(),
        });
      });
    }

    // The +/-0.5s nudge buttons were removed 2026-08-16. The
    // _offset machinery stays because _position() reads it; it is simply always
    // 0 now, so the offset readout in _renderSrcNote never fires.

    this._prevEl.addEventListener('click', () => this._previous());
    this._nextEl.addEventListener('click', () => this._transport('media_next_track'));
    // Toggle against whatever entity _transport would command, not the entity
    // being read for lyrics — those differ whenever SpotifyPlus is attached.
    this._playEl.addEventListener('click', () =>
      this._transport(this._isPlaying() ? 'media_pause' : 'media_play')
    );

    const fsEl = this._root.querySelector('.fs');
    if (!this._config.show_fullscreen) fsEl.style.display = 'none';
    else
      fsEl.addEventListener('click', () => {
        // HA's router listens for location-changed; a bare pushState leaves the
        // frontend showing the old view.
        history.pushState(null, '', this._config.full_screen_path);
        window.dispatchEvent(new CustomEvent('location-changed', { detail: { replace: false } }));
      });

    this._plEl.addEventListener('click', () => {
      const ev = new Event('hass-more-info', { bubbles: true, composed: true });
      ev.detail = { entityId: this._config.spotifyplus };
      this.dispatchEvent(ev);
    });
  }

  // Prefer SpotifyPlus when it is attached — it drives the actual Spotify
  // session and its queue. Otherwise command whatever entity is reporting.
  _transportEntity() {
    const sp = this._hass && this._hass.states[this._config.spotifyplus];
    if (sp && PLAYING.includes(sp.state)) return this._config.spotifyplus;
    return this._entity;
  }

  _isPlaying() {
    const id = this._transportEntity();
    const s = id && this._hass.states[id];
    return !!s && s.state === 'playing';
  }

  _renderPlayPause() {
    if (!this._playEl) return;
    const ico = this._playEl.querySelector('ha-icon');
    const want = this._isPlaying() ? 'mdi:pause' : 'mdi:play';
    if (ico && ico.getAttribute('icon') !== want) ico.setAttribute('icon', want);
  }

  _isMuted() {
    const id = this._transportEntity();
    const s = id && this._hass.states[id];
    return !!(s && s.attributes.is_volume_muted);
  }

  // Muted and volume-zero are different states and must look different, or the
  // button appears to do nothing when you unmute a track sitting at 0.
  _renderVolIcon(v) {
    const ico = this._volWrap && this._volWrap.querySelector('.volico');
    if (!ico) return;
    const muted = this._isMuted();
    const want = muted
      ? 'mdi:volume-off'
      : v <= 0
      ? 'mdi:volume-mute'
      : v < 0.5
      ? 'mdi:volume-medium'
      : 'mdi:volume-high';
    if (ico.getAttribute('icon') !== want) ico.setAttribute('icon', want);
    if (muted) ico.setAttribute('data-muted', '');
    else ico.removeAttribute('data-muted');
    ico.title = muted ? 'Unmute' : 'Mute';
  }

  _renderVolume() {
    if (!this._volEl || !this._config.show_volume || this._volDragging) return;
    const id = this._transportEntity();
    const s = id && this._hass.states[id];
    const v = s && s.attributes.volume_level;
    // Hide rather than show a dead control when the target has no volume.
    if (typeof v !== 'number') {
      this._volWrap.style.display = 'none';
      return;
    }
    this._volWrap.style.display = '';
    const pct = Math.round(v * 100);
    if (Number(this._volEl.value) !== pct) this._volEl.value = String(pct);
    this._renderVolIcon(v);
  }

  /* Previous behaves like Spotify's: it restarts the current track, and only
     goes back a track if you are already near the start. The common case is
     almost always 'play that again', and a plain previous-track made the common
     case the hard one.

     'Press it twice' needs no double-click timer and deliberately has none: the
     first press restarts, which puts the position inside the window, so the
     second press falls through to the real previous track on the same rule.

     The window is checked against OUR OWN restart timestamp, not the reported
     position. SpotifyPlus can be slow to publish a new position after a seek,
     and a stale >3s reading would restart the track a second time instead of
     going back - the exact case the feature exists for. */
  async _previous() {
    const id = this._transportEntity();
    if (!id) return;
    const s = this._hass.states[id];
    const win = (this._config.prev_restart_seconds || 3) * 1000;
    const justRestarted = this._restartedAt && Date.now() - this._restartedAt < win + 1000;
    // SUPPORT_SEEK = 2. A player that cannot seek keeps the old behaviour
    // rather than silently doing nothing.
    const canSeek = !!(s && s.attributes.supported_features & 2);

    if (!justRestarted && canSeek && this._position() > win / 1000) {
      this._restartedAt = Date.now();
      await this._stopWarm();
      this._hass.callService('media_player', 'media_seek', {
        entity_id: id,
        seek_position: 0,
      });
      return;
    }
    this._restartedAt = 0;
    this._transport('media_previous_track');
  }

  async _transport(service) {
    const id = this._transportEntity();
    if (!id) return;
    await this._stopWarm();
    this._hass.callService('media_player', service, { entity_id: id });
  }

  // Same reason as the Spotify card: the warm loop cannot tell deliberate
  // playback from Spotify re-asserting itself, so it pauses both.
  async _stopWarm() {
    try {
      const s = this._config.prewarm_script;
      if (!s || !this._hass.states[s] || this._hass.states[s].state !== 'on') return;
      // NOT script.turn_off - it does not cancel a running script here.
      await this._hass.callService('input_boolean', 'turn_on', {
        entity_id: this._config.prewarm_abort,
      });
      // The warm zeroes the group volume and restores it on exit; do it here
      // too so a crashed run can never leave the house silent.
      if (this._config.prewarm_cast) {
        const v = parseFloat(
          (this._hass.states[this._config.prewarm_volume] || {}).state
        );
        await this._hass.callService('media_player', 'volume_set', {
          entity_id: this._config.prewarm_cast,
          volume_level: isFinite(v) && v > 0.05 ? v : 0.22,
        });
        await this._hass.callService('media_player', 'volume_mute', {
          entity_id: this._config.prewarm_cast,
          is_volume_muted: false,
        });
      }
    } catch (err) {
      /* never block playback on this */
    }
  }

  _renderSrcNote() {
    if (!this._srcEl) return;
    const L = this._lines;
    if (!L || L.kind === 'none' || L.kind === 'instrumental') {
      this._srcEl.textContent = '';
      return;
    }
    const bits = [];
    // show_source:false drops the "via LRCLIB" attribution but KEEPS the offset
    // readout below — that readout is the only visible feedback the +/-0.5s
    // buttons have, so it must survive wherever those buttons do.
    if (this._config.show_source)
      bits.push(L.kind === 'plain' ? 'Unsynced — via ' + (L.src || 'LRCLIB') : 'via ' + (L.src || 'LRCLIB'));
    if (this._offset) {
      bits.push('sync ' + (this._offset > 0 ? '+' : '') + this._offset.toFixed(1) + 's');
    }
    this._srcEl.textContent = bits.join('  ·  ');
  }

  _renderHeader() {
    const a = this._attrs();
    // Plain-http LAN art (cast apps) is blocked as mixed content on phones; HA's proxy copy isn't.
    const art = (/^http:/i.test(a.entity_picture || '') && a.entity_picture_local)
      ? a.entity_picture_local
      : (a.entity_picture || '');
    if (this._artEl.getAttribute('src') !== art) this._artEl.setAttribute('src', art);
    this._artEl.style.visibility = art ? 'visible' : 'hidden';
    this._bgEl.style.backgroundImage = art ? 'url("' + art + '")' : 'none';
    this._titleEl.textContent = a.media_title || '';
    this._artistEl.textContent = a.media_artist || '';
    this._plEl.style.display = this._config.show_playlists ? '' : 'none';

    // SUPPORT_PREVIOUS_TRACK = 16, SUPPORT_NEXT_TRACK = 32
    const id = this._transportEntity();
    const feat = (id && this._hass.states[id] && this._hass.states[id].attributes.supported_features) || 0;
    this._prevEl.disabled = !(feat & 16);
    this._nextEl.disabled = !(feat & 32);
  }

  _renderIdle(msg) {
    if (this._srcEl) this._srcEl.textContent = '';
    this._scrollEl.innerHTML = '';
    const d = document.createElement('div');
    d.className = 'msg';
    d.textContent = msg;
    this._scrollEl.appendChild(d);
  }

  _renderLines() {
    const L = this._lines;
    if (!L || L.kind === 'none') {
      this._renderIdle('No lyrics found for this track.');
      return;
    }
    if (L.kind === 'instrumental') {
      this._renderIdle('Instrumental.');
      return;
    }
    this._renderSrcNote();
    this._scrollEl.innerHTML = '';
    // Always start at the top — including unsynced lyrics, which never scroll
    // themselves and would otherwise inherit the previous track's offset.
    this._scrollEl.scrollTop = 0;
    this._lineEls = L.lines.map((ln) => {
      const d = document.createElement('div');
      d.className = 'ln' + (L.kind === 'plain' ? ' plain' : '');
      d.textContent = ln.text || ' ';
      if (L.kind === 'synced') {
        d.addEventListener('click', () => {
          this._hass.callService('media_player', 'media_seek', {
            entity_id: this._entity,
            seek_position: Math.max(0, ln.t - 0.3),
          });
        });
      }
      this._scrollEl.appendChild(d);
      return d;
    });
    this._active = -1;
    if (L.kind === 'plain') {
      this._queueEl.textContent = this._queueEl.textContent || '';
    }
    this._fitAll();
    this._tick();
  }

  // True once the position anchor can be believed for the current track.
  //
  // The old version gave up after 3s and trusted the anchor unconditionally.
  // That looked safe but was not: the LRCLIB fetch routinely takes longer than
  // 3s, so by the time _renderLines ran the guard had already expired. The very
  // first tick then used the PREVIOUS track's position, landed on a line near
  // the end, and smooth-scrolled to the bottom — after which the real position
  // arrived and yanked the view back to the top. That is the "loads stuck at
  // the bottom then shoots up" that kept showing.
  //
  // Time alone cannot decide this, so judge the position itself instead.
  _anchorFresh() {
    if (!this._wasTrackChange) return true;

    const pua = this._attrs().media_position_updated_at;
    if (pua && Date.parse(pua) >= this._trackChangedAt - 1500) {
      this._wasTrackChange = false; // latch: a good anchor stays good
      return true;
    }

    // A small position cannot cause the damage this guard exists to prevent —
    // worst case it scrolls a line or two. Let it through so sync is never
    // delayed in the common case of a track starting from the beginning.
    if (this._position() < 20) return true;

    // Large position + an anchor older than the track change means we are
    // reading the previous track's clock. Park at the top rather than fling the
    // view to the end. Long stop so a genuinely mid-track start still syncs.
    return Date.now() - this._trackChangedAt > 20000;
  }

  // Shrink one line just enough to fit its column. Transitions are suspended
  // while measuring, otherwise scrollWidth is read mid-animation and the fit is
  // computed against a size the text is only passing through.
  _fitLine(el) {
    if (!this._config.no_wrap || !el) return;
    const prev = el.style.transition;
    el.style.transition = 'none';
    el.style.fontSize = '';
    const avail = el.clientWidth;
    const need = el.scrollWidth;
    if (avail && need > avail) {
      const base = parseFloat(getComputedStyle(el).fontSize);
      // 0.99 leaves a hair of slack so sub-pixel rounding cannot re-trigger it.
      el.style.fontSize = Math.max(base * (avail / need) * 0.99, 11).toFixed(1) + 'px';
    }
    requestAnimationFrame(() => {
      el.style.transition = prev;
    });
  }

  _fitAll() {
    if (!this._config.no_wrap || !this._lineEls) return;
    this._lineEls.forEach((el) => this._fitLine(el));
  }

  _tick() {
    if (!this._lines || this._lines.kind !== 'synced' || !this._lineEls) return;
    if (!this._anchorFresh()) return; // stay parked at the top
    const pos = this._position();
    const lines = this._lines.lines;

    let idx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].t <= pos) idx = i;
      else break;
    }
    if (idx === this._active) return;
    const prevIdx = this._active;
    this._active = idx;

    this._lineEls.forEach((el, i) => el.classList.toggle('on', i === idx));
    // Both lines changed size: the outgoing one shrank back to base, the
    // incoming one grew. Re-fit each against its new size.
    if (this._config.no_wrap) {
      if (prevIdx >= 0 && this._lineEls[prevIdx]) this._fitLine(this._lineEls[prevIdx]);
      if (idx >= 0) this._fitLine(this._lineEls[idx]);
    }
    if (idx >= 0) {
      const el = this._lineEls[idx];
      const target = el.offsetTop - this._scrollEl.clientHeight / 2 + el.clientHeight / 2;
      this._scrollEl.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
    }
  }
}

customElements.define('lyrics-card', LyricsCard);
window.customCards = window.customCards || [];
window.customCards.push({
  type: 'lyrics-card',
  name: 'Lyrics Card',
  description: 'Time-synced lyrics (LRCLIB) for the active media player.',
});
