// Load on the entry (Traefik + Guard) for the resilience and security tests R8, R9, R10 and S5 (docs/TESTES.md).
// Fans: many accounts, each well under the per-account limit. Scalpers: few accounts, each far above it.
// Every request goes to /api/whoami, the test route behind buyer-auth, and is logged for analisar.py:
//   REQ <epoch_ms> <fan|scalper> <status> <forged_identity_passed 0|1>
import http from 'k6/http';

const tokens = JSON.parse(open(__ENV.TOKENS));
const fans = tokens.filter((t) => t.username.startsWith('loadbuyer'));
const scalpers = tokens.filter((t) => t.username.startsWith('loadscalper'));
const base = __ENV.BASE || 'http://localhost:8180';
const duration = __ENV.DURATION || '60s';
const fanRate = Number(__ENV.FAN_RATE || 100);
const scalperRate = Number(__ENV.SCALPER_RATE || 0);

const scenarios = {
  fans: {
    executor: 'constant-arrival-rate', exec: 'fan', rate: fanRate, timeUnit: '1s',
    duration, preAllocatedVUs: 100, maxVUs: 400,
  },
};
if (scalperRate > 0 && scalpers.length > 0) {
  scenarios.scalpers = {
    executor: 'constant-arrival-rate', exec: 'scalper', rate: scalperRate * scalpers.length, timeUnit: '1s',
    duration, preAllocatedVUs: 50, maxVUs: 200,
  };
}
export const options = { scenarios, summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max'] };

function call(kind, account) {
  // A forged identity: the Guard must replace it with the token's own user (strip-identity, ADR-002).
  const res = http.get(`${base}/api/whoami`, {
    headers: { Authorization: `Bearer ${account.access_token}`, 'X-User-Id': '999', 'X-User-Roles': 'organizer' },
    timeout: '10s',
    tags: { kind },
  });
  const forged = res.status === 200 && res.body && res.body.indexOf('X-User-Id: 999') >= 0 ? 1 : 0;
  console.log(`REQ ${Date.now()} ${kind} ${res.status} ${forged}`);
}

let n = 0;
export function fan() { call('fan', fans[(n++ * 7919 + __VU) % fans.length]); }
export function scalper() { call('scalper', scalpers[(n++ + __VU) % scalpers.length]); }
