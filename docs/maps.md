# Maps: sharing and showing locations

Locations are sealed message payloads (`docs/crypto-spec-v1.md` section 4.7). Maps add two things
around them: choosing a place (the location dialog) and seeing it (the card in a bubble and a larger
view). Both need map tiles, and a place search, which in an end-to-end encrypted messenger is a
privacy question before it is a UI one. This is how it is answered.

## Design in one paragraph

The browser only ever talks to this origin. The gateway (`src/gateway/nginx.conf`) proxies two things
to OpenStreetMap: raster tiles (`/map-tiles/{z}/{x}/{y}.png`) and Nominatim place search
(`/map-search/?q=...`). The Content-Security-Policy is unchanged (`img-src 'self' data: blob:`,
`connect-src 'self'`); no third-party host is ever named in it. Leaflet draws the interactive map and
is loaded lazily; the card thumbnail is nine plain `<img>` tiles and needs no library at all.

## What the proxy hides, and what it does not

Hidden from OpenStreetMap: the user's IP address (the gateway's is seen instead), cookies,
`Authorization`, the `Referer`, and any `X-Forwarded-For`. The only identifying header sent upstream is
a descriptive `User-Agent: MessGags-diploma/1.0`, which OSM's tile usage policy requires.

NOT hidden, and worth saying plainly:

- OpenStreetMap (and anyone who can read this server's traffic) sees which **tile numbers** are
  requested, i.e. the area a user is looking at, to within about a kilometre at the card's zoom. A
  location card therefore reveals the place's area to the proxy operator and to OSM when the message
  is rendered, not only when it is sent. The exact coordinates still exist only inside the sealed
  message.
- Search queries (what the user types in the dialog's search box) go to Nominatim through the proxy.
- The gateway can see both. The tile and search locations have `access_log off`, and the cache is
  RAM-only (below), so nothing is retained by this server beyond the one-hour or seven-day cache.
- Following the "Open in Google Maps" link discloses the coordinates to Google. It opens only on a
  click, in a new tab with `rel="noopener noreferrer"`, and the link says so in its title. The link is
  built in one place, `googleMapsUrl()` in `core/models/message-payload.ts`.

Tiles are requested automatically when a location message is shown (the card needs a picture). They
are same-origin and cacheable, but this is a deliberate trade, decided with the owner: a thumbnail
that needed a click per message would defeat the point of §21.

## Gateway blocks

| Location | Upstream | Allowed | Cache | Rate limit (per client address) |
|---|---|---|---|---|
| `^~ /map-tiles/` | `https://tile.openstreetmap.org/{z}/{x}/{y}.png` | GET/HEAD; path must match `^/map-tiles/[0-9]{1,2}/[0-9]+/[0-9]+\.png$`, else 404 | 7 days for 200, 1 minute for 404, 10 s for other errors; stale served if upstream fails; concurrent misses collapse | 20 r/s, burst 60 (a panned map loads a dozen tiles at once) |
| `^~ /map-search/` | `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&q=...&accept-language=...` | GET/HEAD; only `/map-search/` itself; `q` required, at most 300 chars | 1 hour for 200, 10 s for errors | 1 r/s, burst 3 (Nominatim's policy is about one request a second) |

Details that are easy to get wrong:

- `^~`, a resolver (`127.0.0.11`) and the upstream in a variable follow the rest of the file (see
  CLAUDE.md): `^~` because `.png` would otherwise be claimed by the static-asset regex, the variable
  so the Docker DNS name is re-resolved.
- The tile URI is rebuilt from the captured digits (`rewrite ... /$1? break;`), so the query string is
  dropped. The Nominatim URL is built from a fixed template: only `q` (raw, still percent-encoded, so
  it cannot add a parameter) and `accept-language` (only if it is a plain language tag) are copied in.
  `limit`, `format`, `email`, `addressdetails` and the rest cannot be supplied by a client.
- nginx's own 429 is rewritten to the JSON `ErrorResponse` shape by the existing `error_page 429`.
  The search UI tells a 429 ("Too many searches") from other failures.
- The upstream certificate is verified (`proxy_ssl_verify on` against
  `/etc/ssl/certs/ca-certificates.crt`, provided by alpine's `ca-certificates-bundle`). If a gateway
  rebuild ever fails with a certificate error on the map routes, that path is the first thing to check.
- The cache lives in `/var/cache/nginx/maps` and `docker-compose.yml` mounts a **tmpfs** over it
  (256 MB; the zones are capped at 200 MB + 10 MB). RAM-only means which places were looked at or
  searched for is never written to disk and a restart empties it; the price is a cold cache after
  every restart. Running the gateway image without the compose file also works: nginx just creates the
  directory inside the container.
- `Permissions-Policy: geolocation=(self)` already covers "Use my current location"; nothing in
  `security-headers.conf` needed to change.

The gateway image has to be rebuilt for any of this to apply (`docker compose up -d --build gateway`),
and `ng serve` has no proxy, so under `npm start` the tiles 404 and the maps show their fallback.

## Attribution and licences

OpenStreetMap data is © OpenStreetMap contributors (ODbL). The attribution
"© OpenStreetMap contributors" is shown on every map and thumbnail (Leaflet's attribution control,
linking to openstreetmap.org/copyright, and a small label on the static thumbnail) and must not be
removed. The tile servers are a shared community resource: the cache and the rate limits above are
there to keep this application a considerate client. For anything beyond a diploma demo, use a
commercial tile provider or self-host tiles instead of `tile.openstreetmap.org`; only the two upstream
hosts in `nginx.conf` change. Leaflet 1.9.4 is BSD-2-Clause, exact-pinned in `package.json`
(`@types/leaflet` likewise).

## Client

| Piece | Where | Notes |
|---|---|---|
| Geometry and helpers | `core/maps/map-geo.ts` | tile URLs, Web-Mercator tile maths, `parseCoordinates` ("lat, lng" with the bad half named), attribution strings |
| Search | `core/maps/map-search-api.service.ts` | HTTP only; builds `/map-search/?q=...`, validates and caps the response at 6 |
| Lazy Leaflet | `core/maps/map-loader.ts` | `import('leaflet')`, its own chunk (about 38 kB gzipped); nothing loads until a map is shown |
| Interactive map | `shared/ui/map-view` | Leaflet; click / drag marker / Enter picks; arrow keys pan, +/- zoom; touch pinch and drag; `prefers-reduced-motion` turns animations and inertia off; skeleton until the first tile; replaced by coordinates + Google link if tiles fail (3 errors with none loaded, or 10 s with nothing) |
| Thumbnail | `shared/ui/static-map` | 3x3 tiles, fixed height, no library, skeleton until the middle tile, failure message at the same height |
| Dialog | `features/chat/location-dialog` | search, map, coordinates field, current location, title |
| Card | `features/chat/location-card` | thumbnail + text + Google link; opens `location-view-dialog` |
| Larger view | `features/chat/location-view-dialog` | opened through `LocationViewService`, rendered in the chat shell (a bubble's transforms would break a `position: fixed` dialog) |

The map components are used inside `@defer` blocks (the dialogs), so neither the component nor
Leaflet's stylesheet is in the initial bundle. The marker is an inline SVG in a Leaflet `divIcon`, so
no marker image is fetched and no image path has to be patched.

Dark theme: tiles are dimmed with a CSS filter (`--map-tile-filter`), controls and the attribution use
the app's tokens, and the attribution and links stay at 4.5:1 or better on any tile.

## Payload

Unchanged. `location: {lat, lon, accuracy?, label?}`; the title is the existing `label`. Old messages
without one render as "Location". Accuracy is present only for a GPS fix: a place picked on the map or
found by search has none.
