// Edition settings. scripts/build_site.py overwrites this file in each build:
//   free: everything, including the GPL-3.0 historical-basemaps snapshots
//   paid: leaves the GPL data out, so the app's own code can stay proprietary
export const EDITION = {
  name: 'dev',
  // historical-basemaps (GPL-3.0) as the optional "Detailed snapshots" borders
  gplSnapshots: true,
  // shown on the About page, e.g. 'mailto:hello@example.com' or a URL
  contact: '',
};
