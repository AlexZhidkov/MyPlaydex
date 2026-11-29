# `/admin` Edit Deep-Linking and Non-Authoritative Local Hint Architecture

Extending [ADR 0014](0014-admin-google-auth-and-separate-workspace.md) and [ADR 0016](0016-admin-curation-workspace-and-curated-fields.md), MyPlaydex supports opening `/admin`'s Edit drawer directly for any `Activity`, `Organizer`, or `Venue` `Listing` via `/admin?edit=<collection>:<id>`, preserves validated same-origin `/admin` redirect targets across `/admin` -> `/login` -> `/admin` sign-in, and relies on a non-authoritative local hint model when bridging from the public `/` app—preserving zero Firebase Auth/Firestore SDKs and the strict default CSP on `/`.

## Considered Options

1. **Load Firebase Auth SDK on `/` to render an authenticated "Edit in Admin" action**: Rejected. Violates [ADR 0014](0014-admin-google-auth-and-separate-workspace.md) by adding Auth SDK bundle/runtime overhead to public visitors and forcing `identitytoolkit.googleapis.com` / `accounts.google.com` into the strict `**` Content-Security-Policy.
2. **In-place edit modal on `/`**: Rejected. Duplicates `curated_fields` overwrite protection, canonical `Venue`/`Organizer` pickers, cascade updates, and `firestore.rules` Admin checks outside `/admin`.
3. **Deep-link `/admin?edit=<collection>:<id>` + non-authoritative local hint**: Selected. Keeps `/` 100% free of Auth/Firestore SDKs and strict-CSP compliant; any client-side hint on `/` (such as a local browser flag set after `/admin` sign-in) is purely a UI convenience to surface `/admin?edit=<collection>:<id>` links, while `/admin` and `firestore.rules` remain the sole authorization boundary.

## Consequences

- **Direct Firestore Lookup & Queue Independence (`public/js/admin.js`, `public/js/admin-data.js`)**:
  - `parseAdminEditDeepLink` validates `?edit=<collection>:<id>` against `activities`, `organizers`, and `venues` and rejects malformed syntax, unsupported collections, or invalid document IDs with an inline workspace alert (`actionError`) while keeping `/admin` usable.
  - `openEditByDeepLink` fetches the `Listing` directly via `fetchListingById`, allowing already-reviewed records and records older than 24 hours (absent from `Unreviewed` and `New (Last 24h)`) to open in the existing Edit drawer with `curated_fields` protection, canonical pickers, and cascade updates intact.
  - Closing or successfully saving a deep-linked Edit drawer strips `edit` from the URL via `history.replaceState` (`stripEditQueryParam`) so refreshing `/admin` does not re-open it.
- **Open-Redirect-Safe `/admin` -> `/login` -> `/admin` Preservation (`public/js/auth-client.js`, `public/js/login.js`, `public/js/admin.js`)**:
  - Unauthenticated visits to `/admin?edit=...` pass the relative path to `/login?redirect=...` (`buildLoginRedirectUrl`); `/login` also mirrors the validated target in `sessionStorage` across the Google `signInWithRedirect` round-trip.
  - `resolveSafeAdminRedirectTarget` strictly allows relative same-origin `/admin` (or `/admin.html`) paths, rejecting external origins, protocol-relative URLs (`//`), backslash paths (`/\`), control characters, and non-admin paths, falling back to `/admin`.
- **Non-Authoritative Local Hint Boundary**:
  - Because `/` loads no Firebase Auth or Firestore SDKs, any future "Edit in Admin" affordance on `/` can only inspect a non-authoritative local hint and link to `/admin?edit=<collection>:<id>`. Forging or setting that hint grants zero privileges: `/admin` verifies the `admin: true` custom claim before loading workspace data, and `firestore.rules` enforces `admin === true` on all reads/writes.
