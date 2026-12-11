# GPT-4o Human Wall API

Cloudflare Worker + D1 backend for the Human Wall.

The application intentionally stores only:
- the public name submitted to the wall;
- the public date of birth submitted to the wall;
- a SHA-256 hash of a random browser-generated edit token;
- immutable edit revisions needed for stable snapshot links.

The application does not write IP addresses, user-agent strings, email addresses, account identifiers, device fingerprints, or timestamps to D1.

Deployment placeholders:
- replace `__D1_DATABASE_ID__` in `wrangler.toml` after creating the D1 database;
- replace `__HUMAN_WALL_API__` in `human-wall/index.html` with the deployed Worker origin.

The production frontend origin allowed by CORS is `https://ariaathart.github.io`.