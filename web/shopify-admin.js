/**
 * Every Admin API call this app makes.
 *
 *   activeSubscriptions  the shop's plan (no scope: an app reads its own installation)
 *   storeProfile         the store's name, description and domain, to name the app
 *   resolveLinks         products and collections behind app shortcuts (read_products)
 *   appEmbedStatus       whether the embed is on in the live theme (read_themes)
 *
 * There is no OAuth flow. Token exchange turns the App Bridge session token the
 * admin already sends into an Admin API access token carrying the scopes
 * granted at install (shopify.app.toml), so every call is made on behalf of the
 * merchant who is looking at the admin.
 *
 * The access token is held in memory and nowhere else. Losing it on a restart
 * costs one exchange on the next admin load; writing it to disk would make this
 * app a holder of credentials, which the rest of it carefully is not.
 *
 * https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens/token-exchange
 */

const API_KEY = process.env.SHOPIFY_API_KEY || '';
const API_SECRET = process.env.SHOPIFY_API_SECRET || '';
const ADMIN_API_VERSION = process.env.SHOPIFY_ADMIN_API_VERSION || '2026-07';

const TIMEOUT_MS = 10000;

/** shop -> { token, expiresAt }. expiresAt is null for a non-expiring token. */
const tokens = new Map();

/** Refresh this long before Shopify says the token expires. */
const EXPIRY_MARGIN_MS = 60000;

async function post(url, headers, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text().catch(() => '');
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (err) {
      json = null;
    }
    return { status: res.status, ok: res.ok, json, text };
  } catch (err) {
    throw new Error(err.name === 'AbortError' ? 'Shopify did not answer in time' : err.message);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Shopify's own words for a refusal. A bare status code tells nobody whether
 * the problem is the token, the app's configuration or the store, and the body
 * almost always says which.
 */
function reason(res) {
  const errors = res.json && res.json.errors;
  if (Array.isArray(errors)) return errors.map((e) => (e && e.message) || String(e)).join('; ');
  if (errors && typeof errors === 'object') return JSON.stringify(errors);
  if (errors) return String(errors);
  return String(res.text || '').replace(/\s+/g, ' ').trim().slice(0, 300) || 'no details given';
}

/** Swap a verified session token for an offline Admin API token. */
async function exchange(shop, sessionToken) {
  if (!API_KEY || !API_SECRET) throw new Error('SHOPIFY_API_KEY and SHOPIFY_API_SECRET must both be set');
  if (!sessionToken) throw new Error('no session token to exchange');

  const res = await post('https://' + shop + '/admin/oauth/access_token', {}, {
    client_id: API_KEY,
    client_secret: API_SECRET,
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token: sessionToken,
    subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
    requested_token_type: 'urn:shopify:params:oauth:token-type:offline-access-token',
    // The Admin API refuses non-expiring offline tokens outright (HTTP 403).
    // An expiring one comes with a refresh token, which this app ignores: every
    // caller has a fresh session token, so an expired access token is simply
    // exchanged again.
    expiring: '1',
  });

  const token = res.json && res.json.access_token;
  if (!res.ok || !token) {
    const reason = (res.json && (res.json.error_description || res.json.error)) || 'HTTP ' + res.status;
    throw new Error('token exchange failed: ' + reason);
  }

  const entry = {
    token,
    expiresAt: res.json.expires_in ? Date.now() + Number(res.json.expires_in) * 1000 : null,
  };
  tokens.set(shop, entry);
  return entry.token;
}

async function tokenFor(shop, sessionToken) {
  const hit = tokens.get(shop);
  if (hit && (hit.expiresAt === null || hit.expiresAt - EXPIRY_MARGIN_MS > Date.now())) return hit.token;
  return exchange(shop, sessionToken);
}

async function graphql(shop, sessionToken, query, variables) {
  const url = 'https://' + shop + '/admin/api/' + ADMIN_API_VERSION + '/graphql.json';

  let token = await tokenFor(shop, sessionToken);
  let res = await post(url, { 'X-Shopify-Access-Token': token }, { query, variables });

  // A token revoked by an uninstall and reinstall, expired early, or — a 403 —
  // one cached before a change in what Shopify accepts. One fresh exchange,
  // then give up rather than loop.
  if (res.status === 401 || res.status === 403) {
    tokens.delete(shop);
    token = await exchange(shop, sessionToken);
    res = await post(url, { 'X-Shopify-Access-Token': token }, { query, variables });
  }

  if (!res.ok) throw new Error('Admin API HTTP ' + res.status + ': ' + reason(res));
  if (res.json && res.json.errors && res.json.errors.length) {
    throw new Error(res.json.errors.map((e) => e.message).join('; '));
  }
  return (res.json && res.json.data) || {};
}

const ACTIVE_SUBSCRIPTIONS_QUERY = `
  query ActiveSubscriptions {
    currentAppInstallation {
      activeSubscriptions {
        id
        name
        status
        test
        trialDays
        createdAt
        currentPeriodEnd
        lineItems {
          plan {
            pricingDetails {
              __typename
              ... on AppRecurringPricing {
                interval
                price { amount currencyCode }
              }
            }
          }
        }
      }
    }
  }
`;

/**
 * The shop's active subscriptions to this app, newest first, flattened to the
 * fields the plan logic reads. An empty array means the shop is on no paid plan.
 */
async function activeSubscriptions(shop, sessionToken) {
  const data = await graphql(shop, sessionToken, ACTIVE_SUBSCRIPTIONS_QUERY, {});
  const list = (data.currentAppInstallation && data.currentAppInstallation.activeSubscriptions) || [];

  return list
    .map((sub) => {
      const recurring = (sub.lineItems || [])
        .map((item) => item && item.plan && item.plan.pricingDetails)
        .find((details) => details && details.__typename === 'AppRecurringPricing');

      return {
        id: sub.id,
        name: sub.name || '',
        status: sub.status,
        test: Boolean(sub.test),
        trialDays: sub.trialDays || 0,
        createdAt: sub.createdAt || null,
        currentPeriodEnd: sub.currentPeriodEnd || null,
        interval: recurring ? recurring.interval : null,
        price: recurring && recurring.price ? recurring.price : null,
      };
    })
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/* -------------------------------------------------------- store details */

const STORE_PROFILE_QUERY = `
  query StoreProfile {
    shop {
      name
      description
      primaryDomain { url host }
    }
  }
`;

/**
 * The store's own name, description and primary domain. Used to seed the
 * app's identity on first open, and behind the "Use store details" button, so
 * the installed app is named after the store rather than its myshopify handle.
 */
async function storeProfile(shop, sessionToken) {
  const data = await graphql(shop, sessionToken, STORE_PROFILE_QUERY, {});
  const s = data.shop || {};
  return {
    name: s.name || '',
    description: s.description || '',
    primaryDomain: s.primaryDomain ? { url: s.primaryDomain.url, host: s.primaryDomain.host } : null,
  };
}

/* ------------------------------------------------------ catalogue links */

const LINK_ID = /^gid:\/\/shopify\/(Product|Collection)\/\d+$/;

const RESOLVE_LINKS_QUERY = `
  query ResolveLinks($ids: [ID!]!) {
    nodes(ids: $ids) {
      __typename
      id
      ... on Product { title handle status onlineStoreUrl }
      ... on Collection { title handle }
    }
  }
`;

/**
 * Turn product and collection IDs into storefront paths, read live from the
 * catalogue (read_products).
 *
 * Returns a Map of id -> { id, type, title, url, available }. An ID that no
 * longer exists is absent from the map. A product that is not active or not
 * published to the Online Store is present with available: false, because a
 * shortcut to it would open a 404 in the installed app.
 */
async function resolveLinks(shop, sessionToken, ids) {
  const wanted = Array.from(new Set((ids || []).filter((id) => LINK_ID.test(String(id))))).slice(0, 50);
  const out = new Map();
  if (!wanted.length) return out;

  const data = await graphql(shop, sessionToken, RESOLVE_LINKS_QUERY, { ids: wanted });
  for (const node of data.nodes || []) {
    if (!node || !node.handle) continue;
    if (node.__typename === 'Product') {
      out.set(node.id, {
        id: node.id,
        type: 'product',
        title: node.title,
        url: '/products/' + node.handle,
        available: node.status === 'ACTIVE' && Boolean(node.onlineStoreUrl),
      });
    } else if (node.__typename === 'Collection') {
      out.set(node.id, {
        id: node.id,
        type: 'collection',
        title: node.title,
        url: '/collections/' + node.handle,
        available: true,
      });
    }
  }
  return out;
}

/* ------------------------------------------------------- live theme embed */

const LIVE_THEME_QUERY = `
  query LiveThemeSettings {
    themes(first: 1, roles: [MAIN]) {
      nodes {
        id
        name
        files(filenames: ["config/settings_data.json"], first: 1) {
          nodes {
            filename
            body {
              __typename
              ... on OnlineStoreThemeFileBodyText { content }
              ... on OnlineStoreThemeFileBodyBase64 { contentBase64 }
              ... on OnlineStoreThemeFileBodyUrl { url }
            }
          }
        }
      }
    }
  }
`;

/** settings_data.json usually opens with a generated comment block. */
function parseThemeJson(text) {
  const stripped = String(text || '').replace(/^\uFEFF?\s*\/\*[\s\S]*?\*\/\s*/, '');
  return JSON.parse(stripped);
}

async function themeFileText(body) {
  if (!body) return '';
  if (body.content != null) return body.content;
  if (body.contentBase64 != null) return Buffer.from(body.contentBase64, 'base64').toString('utf8');
  if (body.url) {
    const res = await fetch(body.url);
    if (!res.ok) throw new Error('could not download settings_data.json: HTTP ' + res.status);
    return res.text();
  }
  return '';
}

/**
 * Whether this app's embed is switched on in the published theme, read from
 * the theme's own settings (read_themes) rather than guessed from storefront
 * HTML — a cached or password-protected storefront cannot mislead it.
 *
 * Block types in settings_data.json look like
 * "shopify://apps/<app>/blocks/<block handle>/<id>". The trailing id is
 * Shopify's, and is not reliably the `uid` in the extension's toml, so the
 * embed is found by its block handle. When `preferId` is given and some block
 * carries it, only those blocks count — that keeps another app's block that
 * happens to share the handle out of the answer.
 */
async function appEmbedStatus(shop, sessionToken, blockHandle, preferId) {
  const data = await graphql(shop, sessionToken, LIVE_THEME_QUERY, {});
  const theme = data.themes && data.themes.nodes && data.themes.nodes[0];
  if (!theme) return { theme: null, found: false, enabled: false };

  const file = theme.files && theme.files.nodes && theme.files.nodes[0];
  const result = {
    theme: { id: theme.id, name: theme.name },
    found: false,
    enabled: false,
  };
  if (!file) return result;

  const json = parseThemeJson(await themeFileText(file.body));
  // `current` is either the settings object or the name of a preset.
  let current = json.current;
  if (typeof current === 'string') current = (json.presets || {})[current];
  const blocks = (current && current.blocks) || {};

  const marker = '/blocks/' + blockHandle + '/';
  let candidates = Object.values(blocks).filter((block) =>
    block && typeof block.type === 'string' &&
    block.type.startsWith('shopify://apps/') && block.type.includes(marker));

  if (preferId) {
    const exact = candidates.filter((block) => block.type.endsWith('/' + preferId));
    if (exact.length) candidates = exact;
  }

  result.found = candidates.length > 0;
  result.enabled = candidates.some((block) => block.disabled !== true);
  return result;
}

/** Called on app/uninstalled: the token died with the installation. */
function forget(shop) {
  tokens.delete(shop);
}

module.exports = {
  ADMIN_API_VERSION,
  LINK_ID,
  activeSubscriptions,
  appEmbedStatus,
  forget,
  resolveLinks,
  storeProfile,
};
