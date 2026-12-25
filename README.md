# Tomorrow, Together

A small Node.js app for adults who want to share a little company. Members can create an account, post one plan, find complementary plans in the same broad area, send a private introduction, and message after both people agree.

## Run locally

Requires Node.js 22 or newer.

```sh
node server.mjs
```

Open `http://localhost:3000`. Account and message data is written to `data/community.json`; that folder is ignored by Git. Keep it private and back it up securely. To choose another location, set `DATA_FILE` to an absolute path.

## Deploying

For local use, the app stores data in `data/community.json`. For Vercel, connect a PostgreSQL database and provide `DATABASE_URL_POOLED` (or `DATABASE_URL`). The included Vercel function stores the pilot's small community state in one PostgreSQL JSONB row and serializes API writes. It is designed for a small pilot, not high traffic. Vercel's read-only function filesystem is not used for member data.

One Vercel option is Prisma Postgres from the Marketplace. Its current Free plan lists 200,000 operations a month and 2 GB of storage with no credit card; the service can pause queries after free usage limits are reached. Vercel's Marketplace connects the database and injects the connection variables. GitHub Pages cannot run the backend.

## Privacy and safety limits

- Email addresses and password hashes are private; passwords are salted and hashed with Node's `scrypt`.
- Plans are visible only to signed-in members with the same broad area. Exact addresses, phone numbers, and public contact details are not requested.
- A private conversation opens only after the receiving member accepts an introduction.
- Users can close a plan, block a member, report a member, and delete their account.
- Email addresses are not verified and there is no automated identity or background check.
- Reports are saved and block the reported member, but this first version has no moderator dashboard, email alerts, or staffed response process.
- Do not invite the public until the operator has a secure backup, email verification, a way to review and respond to reports, and clear local safeguarding and privacy practices.
