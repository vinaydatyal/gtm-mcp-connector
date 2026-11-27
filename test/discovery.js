/**
 * Regression test for container resolution on a large portfolio.
 *
 * The bug this guards against: resolving a container meant listing containers
 * once per account across every account the identity could see. On an
 * 85-account portfolio that exceeded the Tag Manager quota (25 requests per
 * 100 seconds) a third of the way through, the partial result was cached as
 * if complete, and every later lookup answered "no container matches" while
 * listing the 27 containers it had managed to read — indistinguishable from
 * the container not existing.
 *
 * Run with: npm run test:discovery
 */

import assert from 'node:assert/strict';

process.env.BASE_URL ||= 'http://localhost:8080';
process.env.GOOGLE_CLIENT_ID ||= 'test-client';
process.env.GOOGLE_CLIENT_SECRET ||= 'test-secret';
process.env.SESSION_SECRET ||= 'x'.repeat(43);
// Disable local pacing and the post-403 backoff: this test drives quota
// behaviour deliberately and should not sleep through real windows.
process.env.GTM_MAX_REQUESTS_PER_100S = '0';
process.env.GTM_QUOTA_BACKOFF_MS = '1';

const { clearDiscoveryCache, discover, resolveContainer, _internal } = await import('../lib/gtm.js');
const { config } = await import('../lib/config.js');

// --- a stand-in portfolio: 85 accounts, the target 67th -------------------
const TOTAL = 85;
const TARGET_INDEX = 66;
const TARGET = 'GTM-N52PNPHV';

let calls = [];
let quotaAfter = Infinity;

const accounts = Array.from({ length: TOTAL }, (_, i) => ({
  accountId: String(6000000000 + i),
  name: i === TARGET_INDEX ? 'Bees Build Ltd' : `Client ${i}`,
  path: `accounts/${6000000000 + i}`,
}));

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * Stub at the one network primitive, so the real googleApi, its token
 * handling and its quota pacing all stay in the path under test.
 */
const realFetch = globalThis.fetch;
function installStub() {
  calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);

    // Token endpoint — not part of what is being measured.
    if (u.includes('oauth2.googleapis.com') || u.includes('/token')) {
      return json({ access_token: 'stub-access', expires_in: 3600 });
    }

    calls.push(u);
    if (calls.length > quotaAfter) {
      return json(
        { error: { code: 403, message: 'Quota exceeded', errors: [{ reason: 'rateLimitExceeded' }] } },
        403
      );
    }

    if (/\/accounts(\?|$)/.test(u)) return json({ account: accounts });

    const m = u.match(/accounts\/(\d+)\/containers(\?|$)/);
    if (m) {
      const idx = Number(m[1]) - 6000000000;
      return json({
        container: [
          {
            accountId: m[1],
            containerId: String(100000 + idx),
            name: idx === TARGET_INDEX ? 'beesbuild.ca' : `client-${idx}.com`,
            publicId: idx === TARGET_INDEX ? TARGET : `GTM-CLIENT${idx}`,
            path: `accounts/${m[1]}/containers/${100000 + idx}`,
          },
        ],
      });
    }
    throw new Error(`stub: unexpected ${u}`);
  };
}

let pass = 0;
const results = [];
function check(name, fn) {
  try {
    fn();
    results.push(`  ok   ${name}`);
    pass++;
  } catch (err) {
    results.push(`  FAIL ${name} — ${err.message}`);
  }
}

// -------------------------------------------------------------------------
console.log('\ncontainer resolution on a large portfolio\n');

// 1. A public ID resolves without walking the whole portfolio.
installStub();
clearDiscoveryCache();
quotaAfter = Infinity;
let found = await resolveContainer('rt', TARGET);
const callsToResolve = calls.length;
check('resolves the target container', () => assert.equal(found.publicId, TARGET));
check('stops at the matching account rather than listing all 85', () =>
  assert.ok(callsToResolve <= TARGET_INDEX + 2, `took ${callsToResolve} calls`)
);
check('never lists accounts past the match', () =>
  assert.ok(!calls.some((u) => /accounts\/60000000(7|8)\d\/containers/.test(u)), 'walked past the match')
);

// 2. A second lookup is free.
const before = calls.length;
found = await resolveContainer('rt', TARGET);
check('a repeat lookup costs no API calls', () => assert.equal(calls.length, before));

// 3. Quota exhaustion must not be cached as "does not exist".
installStub();
clearDiscoveryCache();
quotaAfter = 10; // dies well before account 67
let err;
try {
  await resolveContainer('rt', TARGET);
} catch (e) {
  err = e;
}
check('an incomplete index raises 429, not 404', () => assert.equal(err?.status, 429));
check('the error says the index is incomplete', () =>
  assert.ok(err?.detail?.indexIncomplete === true, JSON.stringify(err?.detail))
);
check('the error does not claim the container is absent', () =>
  assert.ok(!/no tag manager container matches/i.test(err.message), err.message)
);
check('the error reports how far it got', () =>
  assert.ok(/of 85 Tag Manager accounts/.test(err.message), err.message)
);

// 4. Progress is kept: a later call continues instead of restarting.
quotaAfter = Infinity;
const beforeResume = calls.length;
found = await resolveContainer('rt', TARGET);
check('resuming finds the container', () => assert.equal(found.publicId, TARGET));
check('resuming does not re-read already-indexed accounts', () =>
  assert.ok(calls.length - beforeResume < TARGET_INDEX, `re-spent ${calls.length - beforeResume} calls`)
);

// 5. An account hint is a single request.
installStub();
clearDiscoveryCache();
quotaAfter = Infinity;
await discover('rt', false, { budget: 0 }); // accounts list only
const beforeHint = calls.length;
found = await resolveContainer('rt', TARGET, { account: accounts[TARGET_INDEX].accountId });
check('an account hint resolves the container', () => assert.equal(found.publicId, TARGET));
check('an account hint costs one request', () =>
  assert.equal(calls.length - beforeHint, 1, `took ${calls.length - beforeHint}`)
);

// 6. discover() reports completeness honestly.
installStub();
clearDiscoveryCache();
quotaAfter = Infinity;
const partial = await discover('rt', false, { budget: 5 });
check('a partial index is reported as incomplete', () => assert.equal(partial.complete, false));
check('a partial index reports what remains', () => assert.equal(partial.remaining, TOTAL - 5));

// 7. A genuinely absent container still 404s once the index is whole.
installStub();
clearDiscoveryCache();
quotaAfter = Infinity;
err = undefined;
try {
  await resolveContainer('rt', 'GTM-DOESNOTEXIST');
} catch (e) {
  err = e;
}
check('an absent container is a 404 after a full search', () => assert.equal(err?.status, 404));
check('the 404 states that every account was searched', () =>
  assert.ok(/All 85 accounts were searched/.test(err.message), err.message)
);

globalThis.fetch = realFetch;

console.log(results.join('\n'));
const total = results.length;
console.log(`\n${pass}/${total} passed\n`);
process.exit(pass === total ? 0 : 1);
