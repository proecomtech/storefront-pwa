# Disabled extensions

Shopify CLI only deploys extensions under `extensions/`. Folders here are kept for
reference and are **not** deployed.

## channel-config (sales channel declaration)

Removed from the app on 2026-12-23, before the January 2027 resubmission.

- The app is listed under **Site optimization**, not Sales channels. App Store
  requirement **4.5.2** says: "If your app doesn't meet Shopify's definition of a
  Sales Channel, remove the Sales Channel configuration."
- Declaring a channel puts the app under the whole **5.7 Sales channel** group
  (Polaris publishing section, account connection, sales attribution,
  `read_only_own_orders`, cart permalinks, and so on). None of that applies to a PWA,
  and the app implemented none of it.
- Requirement 5.9.1 (mobile app builders must be sales channels) is for builders of
  native apps that create their own checkouts. This app makes the Online Store
  itself installable; customers browse and check out through the Online Store
  channel, so it never creates a checkout of its own.

To restore it, move the folder back to `extensions/` and run `shopify app deploy`.
