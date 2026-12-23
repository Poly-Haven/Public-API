# Poly Haven API

The public API behind polyhaven.com, the Blender add-on and many third-party apps. This repository is public: never commit server addresses, credentials or infrastructure notes to it.

## Deploying

**A push to master is a production deploy to millions of users. Never run `git push` here directly.** Deploys go through a script in the website's repo, checked out next to this one, which also validates the result and watches for errors:

```
cd ../polyhaven.com
node scripts/deploy.mjs status
node scripts/deploy.mjs push --api <commit>
```

**Read "Deploying" in `../polyhaven.com/CLAUDE.md` first.** It has the full procedure, including getting Greg's go-ahead for the exact commits, what each verdict means, and how to roll back. Specific to this repo:

- Run `npm run typecheck` before asking for the go-ahead. The deploy workflow runs it too, and stops before touching the servers if it fails.
- The api goes live several minutes before the website, and other apps never update in step with it. Add fields freely, but don't remove, rename or change the type of anything in an existing response without Greg agreeing to it.
- The workflow updates the two servers one after the other, stopping if the first one isn't healthy, then purges `api.polyhaven.com` from Cloudflare. Without that purge, old responses stay cached for 12 hours or more.
- When you add an endpoint that others depend on, add it to `ENDPOINTS` in `../polyhaven.com/scripts/siteChecks.mjs`.
