# Pocketfront PWA — Shopify app

Makes a Shopify storefront installable as an app on desktop (Chrome, Edge,
Safari), Android and iOS, without touching theme code.

A merchant enables one app embed, sets a name and uploads a logo, and the store
gains an install prompt, a home screen icon, a splash screen and a standalone
window.

---

## Read this first: what works, and what cannot

Install works. Offline browsing does not, and on a stock Shopify storefront it
cannot be made to.

| | Desktop Chrome / Edge | Android Chrome | iOS Safari 16.4+ |
|---|---|---|---|
| Installable | yes | yes | yes |
| Home screen / dock icon | yes | yes, maskable | yes |
| Standalone window | yes | yes | yes |
| Splash screen | yes | yes | yes, generated |
| Shortcuts (right-click / long-press) | yes | yes | no |
| In-page Install button opens the native dialog | no¹ | no¹ | never² |
| Offline browsing | no³ | no³ | no³ |

1. Chrome fires `beforeinstallprompt` — the event a custom Install button needs
   — only when a service worker with a `fetch` handler controls the page. See
   the next section for why that cannot happen here. The app detects this and
   shows that browser's own install directions instead, which is why installing
   still works.
2. Safari has never exposed a programmatic install API on any platform.
3. Same root cause as 1.

### Why: Shopify strips `Service-Worker-Allowed`

A service worker can only control pages at or below the path it is served from.
This app's files are served through a Shopify app proxy at `/apps/pwa/`, so a
worker at `/apps/pwa/sw.js` controls `/apps/pwa/` and nothing else — not
`/products/…`, not the home page.

Widening that is what the `Service-Worker-Allowed: /` response header is for.
The server sends it. **Shopify removes it before the response reaches the
browser.** This was measured against a live storefront for
[`apps/izooto-push`](../izooto-push/README.md#worker-scope-confirmed-stripped):
present on a direct request to the backend, absent on the same response through
`/apps/<subpath>/`.

There is no way around it from inside an app:

- A theme asset is served from `cdn.shopify.com` — a different origin, so it
  cannot control the storefront at all, and its `<THEME_ID>` path changes on
  every publish.
- Shopify does not let anyone put a file at the domain root.
- No Liquid template can be served with a JavaScript content type.

So the worker is scope-limited to `/apps/pwa/`, and always will be through this
route. What changed is what lives at that path: the app's manifest now launches
at a **shell** served from the proxy root, inside the one directory the worker
is allowed to control.

- Online the shell is invisible. It registers the worker, then replaces itself
  with the merchant's own start URL, so the customer lands on the storefront
  exactly as before.
- Offline it is the difference between the app opening and the app failing. A
  cold launch with no connection is served from cache and shows a branded
  "you are offline" screen that reloads itself the moment a connection returns,
  instead of the browser's error page.

**The catalogue is still out of reach** — `/products/…`, `/collections/…` and
the cart are outside the worker's scope and no setting changes that. Offline
covers the launch, not browsing. The storefront check reports which case a given
store is in. If Shopify ever forwards the header, full offline browsing becomes
a checkbox rather than a project, and `manifest.startUrlFor` is the one function
that has to change.

**None of this affects installing.** Chrome dropped the service worker
requirement for installing from the browser menu in Chrome 108 (Android) and 112
(desktop) — a manifest over HTTPS is enough, which is exactly what this app
serves.

---

## Why the app exists at all

One rule: a manifest's `start_url` must be same-origin with the manifest.

Upload `manifest.json` as a theme asset and it is served from
`cdn.shopify.com`, where `start_url: "/"` resolves to the CDN root. Chrome
rejects it and the store is not installable — and the asset path contains a
theme ID that changes every time the theme is published or duplicated.

An **app proxy** fixes it. `/apps/pwa/*` is a permanent, same-origin path on the
storefront's own domain that survives every theme change. The manifest, icons,
iOS launch images and storefront script are all served from there.

---

## Layout

```
shopify.app.toml                  app config + [app_proxy]
test/smoke.js                     npm test — boots the server, exercises both surfaces
extensions/storefront-pwa/        theme app embed — injects the manifest link
  blocks/pwa.liquid
web/
  server.js                       routes: proxy surface + embedded admin
  settings.js                     per-shop JSON store
  stats.js                        per-shop install counters (in memory, flushed to JSON)
  validate.js                     coercion for everything the admin sends
  manifest.js                     manifest construction + iOS splash table
  images.js                       sharp: icon, maskable, splash rendering
  auth.js                         session tokens, proxy signature, webhook HMAC
  pages.js                        offline page + storefront self-test
  reports.js                      PageSpeed runs + installability checks, per shop
  plans.js                        the three plans and what each one buys
  billing.js                      which plan each shop is on, and how that is learned
  admin-page.js                   the seam server.js talks to
  admin/                          the embedded admin (no build step)
    styles.js                     stylesheet
    markup.js                     form and navigation helpers, and their escaping
    views.js                      sidebar + all ten pages, all present at once
    client.js                     the browser script, as a string
  storefront/pwa.js               runs on every storefront page
  storefront/sw.js                service worker (dormant — see above)
```

Two surfaces with different trust models:

- **`/pwa/proxy/*`** — public, cacheable, no session. Reached from the storefront
  as `/apps/pwa/*`. A `<link rel="manifest">` fetch is uncredentialed by spec, so
  there is nothing here to authenticate.
- **`/` and `/api/*`** — the embedded admin. Every write is authorised by an App
  Bridge session token, and the shop comes from the token's `dest` claim, never
  from the request.

The app requests two read-only scopes, `read_products` and `read_themes`, and stores
no access token. Admin API tokens are obtained per request by token exchange from
the session token and held in memory (`web/shopify-admin.js`). What it reads:

| Admin API call | Scope | Used for |
| --- | --- | --- |
| `shop { name description primaryDomain }` | none | Naming the app after the store on first open; **Use store details** |
| `nodes(ids:)` on `Product` / `Collection` | `read_products` | Shortcuts picked with the resource picker, re-resolved to the current handle on every save |
| `themes(roles: [MAIN]) { files(["config/settings_data.json"]) }` | `read_themes` | Whether the app embed is on in the live theme (Home, Quick setup) |
| `currentAppInstallation { activeSubscriptions }` | none | The shop's plan |

---

## Setup

### 1. Link the app

```bash
cd apps/storefront-pwa
npm install
shopify app config link       # writes the real client_id into shopify.app.toml
shopify app deploy            # uploads the theme app embed
```

### 2. Environment

| Variable | Required | What it does |
|---|---|---|
| `SHOPIFY_API_KEY` | yes | Client ID. Without it App Bridge cannot load and the admin will not open. |
| `SHOPIFY_API_SECRET` | yes | Verifies session tokens. Without it the admin is read-only. |
| `DATA_DIR` | yes in production | Where settings and images are written. Must survive a redeploy. |
| `PORT` | no | Defaults to 3009. |
| `PWA_PROXY_BASE` | no | The proxy subpath, for the admin's report and setup checks only. Defaults to `/apps/pwa`. Storefront requests carry it themselves; the admin runs in an iframe with no way to ask, so it has to be told if you changed it. |
| `PWA_APP_HANDLE` | no | The app handle in the Shopify App Pricing URL. Must match `handle` in `shopify.app.toml` or the Upgrade buttons 404. |
| `PWA_PLAN_HANDLE_FREE`<br>`PWA_PLAN_HANDLE_MONTHLY`<br>`PWA_PLAN_HANDLE_ANNUAL` | no | The plan handles as typed in the Partner dashboard. See [Billing](#billing). |
| `SHOPIFY_PARTNER_ORG_ID`<br>`SHOPIFY_PARTNER_API_TOKEN`<br>`SHOPIFY_PARTNER_APP_ID` | no | Enable plan reconciliation. Without them the app cannot see a cancellation made outside itself — see [Billing](#billing). |
| `PAGESPEED_API_KEY` | no | A Google PageSpeed Insights key for the Reports page. Without one the app uses Google's unauthenticated quota. |
| `PWA_VERIFY_PROXY` | no | `true` enforces Shopify's proxy signature. **Default off** — see below. |

Proxy signature verification is off by default because everything under
`/apps/pwa/` is a public static file fetched without a session, and a mismatch
would not fail loudly. It would un-install the PWA for every visitor at once,
with nothing on the storefront to say why. Turn it on only after confirming it
passes.

### 3. Turn on the app embed

Theme editor → **App embeds** → enable **Pocketfront PWA**. Nothing works until
this is on: it is what puts `<link rel="manifest">` in `<head>`.

### 4. Configure

Apps → Pocketfront PWA. Set the name and short name, upload a square logo of at
least 512×512, and set the theme and background colors. Everything else has a
working default.

Until a logo is uploaded the app generates a placeholder icon from the store's
initial, so the store is installable from the moment the embed is on.

The admin is ten pages behind a sidebar:

| Page | What it does |
|---|---|
| **Home** | The install figures, the two theme steps the app cannot do for you, and where to go for everything else. |
| **Configuration** | Name, short name, description, logo, theme and background colors — with a live phone preview of the home screen and the splash screen. |
| **Install message** | The invitation card: title, up to five benefit bullets, body copy, button label and its two colors, delay, position, dismissal period. Previews as Android and as iOS, which differ because Safari has no install dialog to open. |
| **Cache assets** | What the service worker keeps (home page, Google Fonts, storefront pages, CSS/JS, images), the precache list — a paid control, shown disabled on Free — and the forced-refresh block. |
| **Offline page** | The title and message shown with no connection, previewed on a phone. |
| **Settings** | Launch behaviour, shortcuts, language and categories, iOS, install-dialog screenshots, the service worker toggle, and the master switch. |
| **PWA / Performance reports** | A PageSpeed run against the home page, a collection, product or CMS page by handle, or any custom path on the store, plus this app's own installability score, stored as a history of up to twenty. |
| **Analytics** | Installs and dismissals split by iOS / Android / desktop, a daily chart, and the full funnel. |
| **Quick setup wizard** | The installability checks, run against the live storefront, each failing one saying what to do. |
| **FAQs** | The questions this app actually gets asked. |
| **Plans** | The three plans, what each covers, and a link to Shopify's own checkout. See [Billing](#billing). |

Every page saves the whole settings object, so it does not matter which Save
button you press or where you were standing when you edited something. The four
Enable/Disable strips are the exception: they save on click, because a strip that
says "Enabled" while the server still thinks otherwise would be a lie.

Three things are worth knowing about before you use them.

**The icon previews are the real renders, not the file you picked.** The same
icon is shown three times — square for desktop and iOS, squircle and circle for
Android — because the commonest way a PWA icon goes wrong is a logo whose edges
vanish under Android's circular mask, and that is invisible in a flat thumbnail.
The placeholder is rendered here too, so the previews are never empty.

**There are two off switches, and they do different jobs.** The theme app embed
decides whether the tags are on the page at all; that is a theme change, made in
the theme editor, and it needs the theme published. The Status switch leaves the
theme alone and serves a manifest asking for a plain browser tab, which no
browser offers to install — it is the one to reach for when something looks
wrong on a live store. Existing installs keep working either way.

**The PWA score is ours, not Google's.** Lighthouse dropped its PWA category in
2024, so there is nothing left to defer to. The score on the Reports page and in
the Quick setup wizard is the share of thirteen installability conditions your
live storefront currently meets — the manifest reachable through the proxy, the
192 and 512 icons Chrome insists on, a maskable icon, the embed actually on the
page. Both pages list them one by one with what to do about each failure. The
four Lighthouse categories beside it (Performance, Accessibility, Best Practices,
SEO) are real PageSpeed numbers; if PageSpeed cannot reach the store — a password
-protected store, or an exhausted quota — the report is still stored with the
installability half filled in and the reason recorded.

### 5. Verify on the storefront

```
https://<your-store>/apps/pwa/check
```

Run it on the storefront, not from the admin iframe — a service worker's real
scope and whether `beforeinstallprompt` fires can only be observed from the
origin in question. The page reports secure context, whether the manifest loads
and parses, whether `start_url` is same-origin, whether every declared icon
actually returns an image, the worker's real scope, and whether a programmatic
install prompt is available.

```bash
# Or from a terminal:
curl -s  "https://<your-store>/apps/pwa/manifest.json" | head -40
curl -sI "https://<your-store>/apps/pwa/icon-512.png"
curl -s  "https://<your-store>/apps/pwa/health"
```

---

## How settings are split

Almost everything lives in the **app admin**, because the app generates the
manifest and a second copy of those values in the theme editor would drift from
it within a week. The **theme app embed** only decides whether and where the PWA
loads, which is a theme decision.

The one deliberate exception is the theme color override in the block:
`<meta name="theme-color">` has to be in the HTML at first paint to tint the
address bar before any script runs. Left blank — the default — the runtime
injects the admin's value, and it never overwrites a `theme-color` the theme
already set.

## Adding an install button to a theme

Any element with `data-pwa-install` triggers the install flow:

```liquid
<button type="button" data-pwa-install>Install our app</button>
```

Handled by delegation, so it works for markup rendered after the script runs.
Where the browser allows it, this opens the native dialog; everywhere else it
shows that browser's own directions.

The runtime also puts `pwa-standalone` on `<html>` when the store is running as
an installed app, which is the hook for hiding an "install" banner or a browser
chrome affordance from customers who already installed:

```css
.pwa-standalone .site-header__install { display: none; }
```

`window.ShopifyPWA` exposes `install()`, `dismiss()`, `platform`, `standalone`,
`canPrompt` and the service worker's real scope.

---

## Billing

Three plans. Billing itself is **Shopify App Pricing** (formerly Managed
Pricing): the plans are defined in the Partner dashboard, Shopify hosts the
checkout, and this app creates no charges, sees no card and — the part that made
it the right choice here — **needs no Admin API scopes**. That is what lets an
app with no OAuth flow and no stored access token charge money at all.

| | Free | Pro | Pro, yearly |
|---|---|---|---|
| Price | $0 | **$5.99** / month | **$4.99** / month, billed yearly at $59.88 |
| Installs | 100 a month | Unlimited | Unlimited |
| Dashboard | ✓ | ✓ | ✓ |
| Settings | ✓ | ✓ | ✓ |
| Help & support | ✓ | ✓ | ✓ |
| Precache list | — | ✓ | ✓ |
| Reports | — | ✓ | ✓ |

The free plan is a working PWA, not a trial. The manifest, the icons, the iOS
launch screens, the offline page, the install message, the service worker, the
five cache rules and the quick setup wizard are all on it. A paid plan adds the
Reports section — PageSpeed runs and per-device analytics — the precache file
list, and the removal of the install cap.

Two kinds of entitlement, because they gate different things. **Sections** are
whole nav groups, and `reports` is the only one a plan can withhold. **Features**
are individual controls inside a section every plan has: `precache` is one,
because it sits in Settings next to the cache rules that are not withheld. Both
live in `web/plans.js`.

### The install cap

The free plan covers 100 installs in a UTC calendar month. Past that the app
**stops offering its own install card** until the 1st.

It does not make the manifest uninstallable, and that is deliberate. Switching
`display` to `browser` would break Chrome's own install button for a customer
who never saw the card, and — worse — would change how the app behaves for
everyone who had already installed it. The cap limits the app, not the store.

Two consequences worth knowing. Installs from the browser's own menu still
arrive and still count, so the figure can read `104 of 100`; it is not clamped,
because the clamped number would be a lie. And `pwa.js` is cached for ten
minutes, so the cut-off reaches visitors within ten minutes of the hundredth
install rather than at it — the alternative is serving an uncached script to
every visitor of every shop for the sake of a counter.

### How the app knows which plan a shop is on

**Live, from Shopify, on every admin load.** `GET /api/plan` exchanges the
merchant's App Bridge session token for an Admin API token
([token exchange](https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens/token-exchange))
and reads `currentAppInstallation.activeSubscriptions`, which needs no scopes.
The answer is the plan the app enforces, and the Plans page shows it in a
**Live status from Shopify** card — subscription name, price, renewal date, and
a *Test charge* label when Shopify made a test subscription (development stores,
App Store review). The token lives in memory only (`web/shopify-admin.js`);
answers are reused for 60 seconds, and *Check again* bypasses that.

If that call fails, the recorded plan stands and the card says why; the two
signals below are then what the record rests on.

Shopify App Pricing sends **no webhooks** for subscription changes;
`APP_SUBSCRIPTIONS_UPDATE` was deprecated in April 2026. Two signals are left,
and `web/billing.js` uses both:

1. **The redirect.** Shopify returns the merchant to the app with
   `?plan_handle=…` after they subscribe. The admin posts that to `POST
   /api/plan` **behind a session token**, so the shop comes from the token's
   `dest` claim and one merchant can never claim a plan for another's shop.
   This covers every change made through the app.
2. **The Partner API.** `activeSubscription(appId, shopId)` is the only way to
   see a change made *outside* the app — a cancellation from Settings › Apps and
   sales channels, a freeze for non-payment. It needs Partner org credentials,
   so it is optional and off until `SHOPIFY_PARTNER_*` are set. When on, it runs
   at most once an hour per shop, on the admin's own `/api/plan` call.

**With reconciliation off, the recorded plan stands.** That is a stated
trade-off, not an oversight: signal 1 is merchant-authenticated but is not
cryptographically bound to a real subscription, so a merchant determined enough
to edit a URL could claim a plan they never paid for. The admin says which state
a shop is in — "Confirmed with Shopify" or "not configured to re-check it" — on
the Plans page rather than implying an authority it does not have. Set the
Partner credentials and the record corrects itself within the hour.

Two failure directions are chosen deliberately, both in `web/plans.js`:

- An **unrecognised plan handle on an active subscription** resolves to the paid
  tier, never to Free. A handle typo in the Partner dashboard should cost a
  little revenue, not lock a paying merchant out of what they bought.
- A **Partner API failure** leaves the recorded plan alone. An outage must not
  downgrade every paying merchant at once.

### Where it is enforced

In the server, not the admin.

- `requireSection('reports')` guards all four `/api/reports` routes and answers
  **402** with the upgrade URL.
- `/api/stats` withholds the per-device breakdown on Free while still returning
  the totals the Home page needs on every plan.
- `POST /api/settings` forces `serviceWorker.precache.enabled` to false on Free
  and says so in the save warnings. **The URL list is written through
  untouched** — a shop that downgrades and later upgrades gets its files back
  rather than an empty box and no explanation.
- The `/sw.js` route checks the plan *again* when it builds the precache list.
  A shop that downgrades still has `enabled: true` on disk and nobody ever has
  to press Save again, so the entitlement has to be read where the list is
  served, not only where it was written.

The sidebar padlocks, the upgrade panels and the disabled precache block are
there so a merchant sees the boundary before they hit it — they are not the
boundary.

## Install figures

The **Home** and **Analytics** pages answer the question the app exists to
answer: is anyone actually installing this. Five counters, sent from
`storefront/pwa.js` as a `navigator.sendBeacon` POST to
`/apps/pwa/event?type=<event>&p=<device>`, held in memory and flushed to
`DATA_DIR/stats/<shop>.json` every five seconds.

| Event | Fired when | Deduplicated |
|---|---|---|
| `shown` | The install card appears | Once per tab session |
| `clicked` | The visitor asks to install, by the card's button or a theme's `data-pwa-install` element | Once per tab session |
| `dismissed` | The visitor says no — "Not now", "Got it", or a declined native dialog | Once per tab session |
| `installed` | `appinstalled` fires, or `userChoice` resolves as accepted | Once per browser, forever |
| `launch` | A page loads in standalone display mode | Once per browser per UTC day |

The card's corner **×** is deliberately not a dismissal. It hides the card for
this screen and lets it return on the next page view; the two labelled buttons
mean "stop asking" and are what set the dismissal period. Counting the × would
make the dismissal figure a measure of how many pages someone browsed.

Each event carries a device family — `ios`, `android`, `desktop`, or `other` —
so the Analytics page can split installs and dismissals the way a merchant
actually reads them. The family is decided by the storefront script, which had to
work it out anyway to choose which install directions to show, rather than being
re-derived from a User-Agent on the server where the two could disagree. Anything
unrecognised collapses into `other`: the value arrives in a query string on a
public endpoint, and an open key space there would become an open-ended set of
keys in a file kept for six months. Counters recorded before the split existed
stay in `other` too — there is no honest way to attribute them after the fact.

Three things about these numbers are worth stating plainly, and the admin states
them too rather than presenting a count that looks more exact than it is:

- **They are keyed on browser storage.** One customer installing on a phone and a
  laptop is two; one who clears site data and reinstalls is also two.
- **iOS installs are counted late.** Safari fires neither `appinstalled` nor
  `beforeinstallprompt`, so an iOS install leaves no trace at the moment it
  happens. The first *launch* of the installed app is the only evidence there
  will ever be, and an iOS home screen app has its own storage separate from
  Safari's — so the install is counted then, by `countLaunch`. Without that, iOS
  would read as zero installs forever.
- **The endpoint is public, and has to be.** It is called from a storefront page
  with no session, so the counts are a number anyone with the URL can add to.
  There is a per-address cap of 60 events a minute, which makes inflating them
  cost more than a loop, and that is as far as a counter is worth defending.

Nothing that identifies a person is sent or stored — the beacon carries an event
name and a device family and nothing else, and the file holds a handful of
integers per day.

Days are bucketed **midnight to midnight UTC**, not in the shop's timezone: the
server does not know what timezone the shop trades in, and a bucket boundary
that moves with the reader is worse than one that is stated. Buckets are kept for
180 days.

## Caching

| Path | Cache-Control | Why |
|---|---|---|
| `manifest.json` | `max-age=300` | Short enough that a renamed app appears within a coffee break. |
| `pwa.js` | `max-age=600` | Config is baked in, so it must not be pinned for long. |
| `sw.js` | `no-cache` | A long-cached service worker is a fix you cannot ship. |
| icons, splash, screenshots | `max-age=31536000, immutable` | Content-addressed by `?v=<rev>`. The rev hashes the upload *and* the colors and initial that the maskable, splash and placeholder renders are drawn from, so changing any of them changes every URL. |
| `/offline`, `/check`, `/health` | `no-store` | A CDN copy of "you are offline" served to an online visitor is memorable. |
| `/event` | `no-store`, POST only | A cacheable GET would have the edge answering the second install of the day and never reaching the counter. |

### What the worker itself caches

The **Cache assets** page has five switches and a precache list, and they only
bite where the worker has scope — which on a stock Shopify storefront is
`/apps/pwa/` and nothing else, for the reason at the top of this file. They ship
configurable anyway: the day a store ends up behind a reverse proxy that can
serve `/sw.js` from the root, narrowing the rules is a switch rather than a
redeploy, and a merchant chasing a stale asset needs something to turn.

| Switch | Covers |
|---|---|
| Home page | Navigations to `/` |
| Storefront pages | Every other storefront navigation |
| CSS and JavaScript | `style` and `script` destinations, same-origin or `cdn.shopify.com` |
| Images | `image` destinations |
| Google Fonts | `fonts.googleapis.com` and `fonts.gstatic.com`, which are one decision because caching the stylesheet without the font files is caching neither |

Carts, checkouts, accounts, search and every Shopify internal path are excluded
whatever is switched on. All five rules are on every plan.

**Precaching is a paid control** — see [Billing](#billing). Entries are limited
to paths on the storefront and files on `cdn.shopify.com` or Google Fonts: every
entry is a request this app makes every first-time visitor's browser perform, so
a third-party URL there would be the app fetching someone else's server from a
customer's browser.
Entries are fetched one at a time rather than through `cache.addAll`, which is
all-or-nothing: one 404 in a pasted list would otherwise leave the app shell
uncached too.

Changing any of these, or the offline wording, bumps the service worker's cache
version, so a returning visitor's next page view discards the caches built under
the old rules.

## Forcing a refresh

Four caches sit between the admin and a customer's phone, and the admin's **Not
seeing your changes?** section forces the two that can be forced.

| Cache | Held by | What the button does |
|---|---|---|
| Derived renders — icons, maskables, splash screens, thumbnails | Browser and CDN, `immutable` for a year | Bumps `renderVersion`, which feeds `renderRev`, so **every URL moves**. Deletes the superseded files from disk. |
| Service worker Cache Storage | The visitor's browser | Bumps `serviceWorker.cacheVersion`. `sw.js` deletes every `shopify-pwa-*` cache that is not the current pair when it activates, and since `sw.js` is `no-cache` and `pwa.js` re-registers on every page view, that lands on the **visitor's next page view**. |
| `manifest.json`, `pwa.js` | Browser and CDN, `max-age` 300 and 600 | **Nothing.** There is no purge API for app proxy responses. They expire on their own within ten minutes, which is exactly why they are cached for minutes and not for the year the icons get. |
| An app already on a home screen | The operating system | **Nothing.** The name and icon were captured at install. Android may pick up a manifest change eventually; iOS needs a reinstall. |

`renderVersion` exists because every other input to `renderRev` is something a
merchant might not want to change. The renders are served immutable for a year,
so without a value that can be moved on demand there is no way to flush one that
is stale for a reason nobody anticipated. A counter is the whole fix.

It is not client-writable, and — the part worth knowing if you touch
`validate.js` — it has to be carried across explicitly rather than left to the
`...base` spread. `sanitise()` builds its result on top of `defaults()`, so a
counter that is not named there is silently reset to 1 by the merchant's next
save, undoing the refresh they just asked for. There is a test for exactly that.

## Tests

```bash
npm test
```

Boots the real server on a scratch `DATA_DIR` and makes 135 assertions across
both surfaces: manifest shape and the same-origin `start_url` rule, icon and
splash rendering, the size allow-lists, session-token rejection (no token, wrong
secret, expired, wrong `aud`), settings coercion, the master switch, icon upload
limits, cache-busting on a color change and on a forced refresh, the install
counters and their event allow-list, and the uninstall webhook's HMAC and data
deletion.

Two of those are there because they caught real bugs during development, and
both would have reached a storefront silently:

- **The served `pwa.js` and `sw.js` are parsed, not just checked for the
  placeholder.** The config token also appeared in each template's header
  comment, and `String.replace` with a string pattern substitutes only the first
  occurrence — so the config landed in the comment and the real assignment
  stayed a bare identifier. The result was valid JavaScript that threw
  `ReferenceError` on the first line of every storefront page. `loadTemplate` in
  `web/server.js` now refuses to boot if the token is not unique.
- **A color change must move every icon URL.** Derived renders are served
  `immutable` for a year but were keyed only on the uploaded file's hash, so
  changing the background color — which pads the maskable icons and paints the
  splash screens — would have served stale renders forever.

## Data

`DATA_DIR` holds `shops/<shop>.json`, `assets/<shop>/`, `stats/<shop>.json` and
`reports/<shop>.json`. Uploads are re-encoded to PNG through sharp, which also
discards EXIF and any trailing payload. Derived renders are cached beside the
source, keyed by content hash. Report history is capped at twenty runs per shop.

The `app/uninstalled` webhook deletes all four, and the stats cache entry goes
with the file — a surviving entry would be flushed straight back onto disk on
the next timer tick. Leaving a merchant's logo on disk after they remove the app
is not something to be casual about.

### Compliance webhooks

`/webhooks/compliance` answers all three mandatory privacy topics, behind the
same HMAC gate as `app/uninstalled`:

| Topic | What happens |
| --- | --- |
| `customers/data_request` | 200 with `customer_data_stored: false`. Install events are counted, never attributed — `stats.js` increments a per-day, per-platform integer and writes no customer id, email, IP, order or address — so there is nothing to look up. |
| `customers/redact` | 200, nothing to erase, for the same reason. |
| `shop/redact` | Erases the shop outright, the same four files as an uninstall. Sent ~48 hours after uninstall, so it usually finds the work already done; it is the backstop for an `app/uninstalled` that was missed. |

Every branch answers 200 within one tick. Shopify retries a non-2xx for 48 hours
and treats persistent failure as a compliance breach, so "I hold no such record"
has to be a 200, not a 404. A bad signature is 401 before any handler runs —
that rejection is exactly what the automated review check probes.

The counters assume a single process. The app listens on one port on 127.0.0.1
and is not clustered; two processes sharing a `DATA_DIR` would each hold their
own copy of a shop's counts and the last flush would win.
