# Publishing ChronoGlobe

ChronoGlobe is a static site: no server code, no database. A build is a folder
you upload to any static host.

## 1. Pick an edition

| | Free edition | Paid edition |
| --- | --- | --- |
| Build | `npm run build:free` → `dist/free/` | `npm run build:paid` → `dist/paid/` |
| Borders | Year by year (Cliopatria) and Detailed snapshots (historical-basemaps) | Year by year (Cliopatria) only |
| Size | ~590 files, ~175 MB | ~530 files, ~100 MB |
| Licence duties | The snapshot data is GPL-3.0: the build ships it with its licence text and anyone may copy those files. Keep this edition free. | Every data source allows commercial use with credit. The app's own code can stay proprietary. |

Both editions credit their sources on `about.html`, show a CC BY-SA notice on
each Wikipedia summary, show only freely licensed pictures, linking each one to
its author and licence, and say on every territory panel that the borders are
approximate.

Add a contact line to the About page with `--contact`:

```bash
python3 scripts/build_site.py paid --contact mailto:hello@example.com
```

## 2. Before the first public release

- [ ] **Name.** Search trademark registers (USPTO, EUIPO, your country's office)
      and the app stores for "ChronoGlobe". In late 2026 no app with that exact
      name turned up, but the similar names "ChronosMap" and "Chronas" exist.
- [ ] **Contact.** Add an address or URL with `--contact`. CC BY and the
      Wikimedia projects expect a way to report problems.
- [ ] **Bundle more events.** Only 7 years of events are bundled now. Every
      other year asks the public Wikidata query service live, and that service
      isn't meant to carry a product's traffic. Run, for example,
      `python3 scripts/fetch_events.py 1000 2024` (slow: about one query a
      second, so a few hours) and rebuild. Bundled years make no live Wikidata
      requests.
- [ ] **Wikipedia traffic.** Summaries are fetched live from Wikipedia and
      cached per browser session. That suits modest traffic. At large scale,
      consider [Wikimedia Enterprise](https://enterprise.wikimedia.com/) or
      pre-fetching summaries at build time.
- [ ] **Data refresh.** `npm run fetch-yearly` picks up new Cliopatria
      releases. Rebuild after it.
- [ ] **Privacy.** `about.html#privacy` is accurate for this code: there are no
      cookies or analytics. If you add analytics, payments or accounts, update
      it, and check whether you need a cookie banner (EU/UK).
- [ ] **Accuracy disclaimer.** It's on `about.html#disclaimer`. Keep it if you
      market to schools.

## 3. Host it

Any static host works. The build includes a `_headers` file. Netlify and
Cloudflare Pages read it so code is re-checked on every visit, which means an
update never mixes old and new files. Data is cached for a day.

- **Cloudflare Pages** (free tier, generous bandwidth): `npx wrangler pages deploy dist/paid`
  or connect the repo and set the build output folder. Per-file limit 25 MiB;
  the largest file here is well under that.
- **Netlify**: drag the `dist/<edition>` folder onto app.netlify.com/drop, or
  `npx netlify deploy --dir dist/paid --prod`.
- **GitHub Pages**: on a private repository it needs a paid GitHub plan. It
  ignores `_headers`, so visitors may need a hard reload after updates.

The data folders aren't in git: they're re-created by `npm run fetch-yearly` and
`npm run fetch-data`. Build on a machine that has them, or add those commands
to the host's build step. Python 3.9+ is the only requirement, with no extra
packages.

## 4. Ways to charge (paid edition)

The app has no accounts or payments built in. Common options, from least to
most work:

1. **Pay what you want or donations.** Keep the site open and add a
   Ko-fi, GitHub Sponsors or Buy Me a Coffee link. No code changes.
2. **One-time purchase as an app.** Wrap the site for the stores, for
   example with Capacitor for iOS and Android, or a Trusted Web Activity for
   Google Play. Store fees are 15–30%. The site already has a web app manifest
   and icons, so it can also be installed from the browser.
3. **Subscription or licences for schools.** Put the site behind sign-in
   (Cloudflare Access, Netlify Identity, or a payment provider's customer
   portal such as Stripe or Lemon Squeezy). This needs a small backend or a
   hosted auth service.

Whatever you choose, keep the credits on `about.html` and the notices in the
panel. They are licence conditions, not decoration.
