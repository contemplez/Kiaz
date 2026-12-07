// KIAZ プッシュ通知 Worker（Cloudflare Workers）
// - ブラウザから通知の登録を受け取り（KV に保存）
// - 3時間ごとに Open-Meteo の気圧予報を確認し、注意度が条件以上になりそうなとき Web Push を送る
// 必要な設定: KV バインディング SUBS / シークレット VAPID_PRIVATE_JWK / 変数 VAPID_PUBLIC
// 任意の変数: ALLOWED_ORIGIN（既定 https://kiaz.rhiset.com）, VAPID_SUBJECT

const SENSITIVITY = {
  high:   { lv2: [-0.6, -1.3, -2.2], lv3: [-1.1, -2.3, -4.0], lv4: [-1.7, -3.6, -6.5] },
  normal: { lv2: [-0.9, -1.8, -3.2], lv3: [-1.4, -3.0, -5.5], lv4: [-2.1, -4.8, -8.5] },
  low:    { lv2: [-1.2, -2.5, -4.5], lv3: [-1.9, -4.2, -7.5], lv4: [-2.7, -6.2, -11.0] }
};
const LEVEL_NAME = { 2: 'Lv.2 注意', 3: 'Lv.3 警戒', 4: 'Lv.4 要警戒' };
const HOUR = 3600 * 1000;
const SUB_TTL_SEC = 60 * 24 * 3600;     // 60日更新がなければ自動で削除
const LOOKAHEAD_MS = 36 * HOUR;          // これから36時間以内に始まる（または継続中の）低下を通知
const COOLDOWN_MS = 6 * HOUR;            // 同じ人への通知は最低6時間あける
const MAX_FORECAST_FETCHES = 30;         // 無料枠のサブリクエスト上限（50）に余裕を持たせる

// ---------- 気圧の判定（アプリ本体と同じ考え方） ----------
export function evaluateLevel(d1, d3, d6, cfg) {
  const hit = (t) => d1 <= t[0] || d3 <= t[1] || d6 <= t[2];
  if (hit(cfg.lv4)) return 4;
  if (hit(cfg.lv3)) return 3;
  if (hit(cfg.lv2)) return 2;
  return 1;
}
// 気圧の上昇も、低下と同じ幅の基準で判定する
export function evaluateRiseLevel(d1, d3, d6, cfg) {
  const hit = (t) => d1 >= -t[0] || d3 >= -t[1] || d6 >= -t[2];
  if (hit(cfg.lv4)) return 4;
  if (hit(cfg.lv3)) return 3;
  if (hit(cfg.lv2)) return 2;
  return 1;
}

// items: [{t: epochMs, p: hPa}]（過去1日＋予報）。now 以降の点で判定し、Lv.2以上の連続区間を返す
export function findEvents(items, nowMs, sens) {
  const cfg = SENSITIVITY[sens] || SENSITIVITY.normal;
  const nowHour = Math.floor(nowMs / HOUR) * HOUR;
  const pts = items.map((it, i) => {
    const g = (n) => (i >= n ? items[i - n].p : it.p);
    const d1 = +(it.p - g(1)).toFixed(1), d3 = +(it.p - g(3)).toFixed(1), d6 = +(it.p - g(6)).toFixed(1);
    const down = evaluateLevel(d1, d3, d6, cfg), up = evaluateRiseLevel(d1, d3, d6, cfg);
    return { t: it.t, p: it.p, level: Math.max(down, up), dir: up > down ? 'up' : 'down' };
  }).filter(x => x.t >= nowHour).slice(0, 73);

  const events = [];
  let cur = null;
  const close = () => { if (cur) { cur.endP = cur.extremeP; cur.totalDrop = +(cur.extremeP - cur.startP).toFixed(1); events.push(cur); cur = null; } };
  for (let i = 0; i < pts.length; i++) {
    const pt = pts[i];
    if (pt.level >= 2) {
      if (cur && cur.kind !== pt.dir) close();
      if (!cur) {
        let s = i;
        if (pt.dir === 'down') {
          if (i >= 1 && pts[i - 1].p > pt.p) s = i - 1;
          if (i >= 2 && pts[i - 2].p > pts[s].p) s = i - 2;
        } else {
          if (i >= 1 && pts[i - 1].p < pt.p) s = i - 1;
          if (i >= 2 && pts[i - 2].p < pts[s].p) s = i - 2;
        }
        cur = { kind: pt.dir, start: pts[s].t, end: pt.t, startP: pts[s].p, extremeP: pt.p, maxLevel: pt.level };
      } else {
        cur.end = pt.t;
        if (cur.kind === 'down' ? pt.p < cur.extremeP : pt.p > cur.extremeP) cur.extremeP = pt.p;
        if (pt.level > cur.maxLevel) cur.maxLevel = pt.level;
      }
    } else close();
  }
  close();
  return events;
}

export function pickAlert(events, nowMs, minLevel, kinds = 'both') {
  const c = events
    .filter(e => (kinds === 'both' || e.kind === 'down') && e.maxLevel >= minLevel && e.start <= nowMs + LOOKAHEAD_MS && e.end >= nowMs)
    .sort((a, b) => (b.maxLevel - a.maxLevel) || (Math.abs(b.totalDrop) - Math.abs(a.totalDrop)));
  return c[0] || null;
}

// 夜間（日本時間 22:00〜翌7:00）かどうか
export function isQuietHour(ms) {
  const h = new Date(ms + 9 * HOUR).getUTCHours();
  return h >= 22 || h < 7;
}

const WD = ['日', '月', '火', '水', '木', '金', '土'];
function fmtJst(ms) {
  const d = new Date(ms + 9 * HOUR);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${WD[d.getUTCDay()]}) ${d.getUTCHours()}時`;
}
function ymdJst(ms) {
  const d = new Date(ms + 9 * HOUR);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}

async function fetchForecast(lat, lon) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=pressure_msl&past_days=1&forecast_days=4&timezone=Asia%2FTokyo`;
  const res = await fetch(url);
  if (!res.ok) throw new Error('open-meteo ' + res.status);
  const j = await res.json();
  const out = [];
  for (let i = 0; i < j.hourly.time.length; i++) {
    const p = j.hourly.pressure_msl[i];
    if (p === null || p === undefined) continue;
    out.push({ t: Date.parse(j.hourly.time[i] + ':00+09:00'), p: Number(p.toFixed(1)) });
  }
  return out;
}

// ---------- Web Push（VAPID + aes128gcm） ----------
const te = new TextEncoder();
const b64u = {
  enc(buf) {
    const a = new Uint8Array(buf); let s = '';
    for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  dec(str) {
    let s = str.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    const bin = atob(s); const a = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
    return a;
  }
};
const concat = (...arrs) => { const o = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0)); let p = 0; for (const a of arrs) { o.set(a, p); p += a.length; } return o; };

async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8));
}

export async function encryptPayload(subscription, payloadBytes) {
  const uaPub = b64u.dec(subscription.keys.p256dh);
  const authSecret = b64u.dec(subscription.keys.auth);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const prk = await hkdf(authSecret, ecdh, concat(te.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, prk, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, prk, te.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(payloadBytes, new Uint8Array([2]))));
  return concat(salt, new Uint8Array([0, 0, 0x10, 0]), new Uint8Array([asPub.length]), asPub, ct);
}

export async function vapidAuthHeader(endpoint, env) {
  const jwk = typeof env.VAPID_PRIVATE_JWK === 'string' ? JSON.parse(env.VAPID_PRIVATE_JWK) : env.VAPID_PRIVATE_JWK;
  const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const aud = new URL(endpoint).origin;
  const head = b64u.enc(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u.enc(te.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.VAPID_SUBJECT || 'https://kiaz.rhiset.com/' })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(`${head}.${claims}`)));
  return `vapid t=${head}.${claims}.${b64u.enc(sig)}, k=${env.VAPID_PUBLIC}`;
}

// 戻り値: 'ok' | 'gone'（登録が無効なので削除してよい）| 'error'
export async function sendPush(subscription, payloadObj, env) {
  try {
    const body = await encryptPayload(subscription, te.encode(JSON.stringify(payloadObj)));
    const res = await fetch(subscription.endpoint, {
      method: 'POST',
      headers: {
        Authorization: await vapidAuthHeader(subscription.endpoint, env),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: '43200',
        Urgency: 'normal'
      },
      body
    });
    if (res.status === 404 || res.status === 410) return 'gone';
    return res.ok ? 'ok' : 'error';
  } catch (e) {
    console.log('push error', String(e));
    return 'error';
  }
}

// ---------- 登録 API ----------
async function sha256Hex(s) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(s)));
  return Array.from(h).map(b => b.toString(16).padStart(2, '0')).join('');
}
const subKey = async (endpoint) => 'sub:' + await sha256Hex(endpoint);

function corsHeaders(env, req) {
  const allowed = env.ALLOWED_ORIGIN || 'https://kiaz.rhiset.com';
  const origin = req.headers.get('Origin') || '';
  const ok = origin === allowed || /^http:\/\/localhost(:\d+)?$/.test(origin);
  return {
    'Access-Control-Allow-Origin': ok ? origin : allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
}
const json = (obj, status, cors) => new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json', ...cors } });

function validateSubscribe(b) {
  if (!b || typeof b !== 'object') return 'bad body';
  const s = b.subscription;
  if (!s || typeof s.endpoint !== 'string' || !/^https:\/\//.test(s.endpoint) || s.endpoint.length > 600) return 'bad endpoint';
  if (!s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string') return 'bad keys';
  if (typeof b.lat !== 'number' || typeof b.lon !== 'number' || b.lat < 20 || b.lat > 46 || b.lon < 122 || b.lon > 154) return 'bad location';
  if (![2, 3, 4].includes(b.minLevel)) return 'bad level';
  return null;
}

export async function handleRequest(req, env) {
  const cors = corsHeaders(env, req);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  const url = new URL(req.url);
  if (req.method !== 'POST') return json({ ok: true, service: 'kiaz-push' }, 200, cors);
  const raw = await req.text();
  if (raw.length > 4096) return json({ error: 'too large' }, 413, cors);
  let b; try { b = JSON.parse(raw); } catch (e) { return json({ error: 'bad json' }, 400, cors); }

  if (url.pathname === '/subscribe') {
    const err = validateSubscribe(b);
    if (err) return json({ error: err }, 400, cors);
    const key = await subKey(b.subscription.endpoint);
    const prev = await env.SUBS.get(key, 'json');
    const rec = {
      subscription: { endpoint: b.subscription.endpoint, keys: { p256dh: b.subscription.keys.p256dh, auth: b.subscription.keys.auth } },
      lat: Math.round(b.lat * 100) / 100, lon: Math.round(b.lon * 100) / 100,
      name: String(b.name || '').slice(0, 40),
      minLevel: b.minLevel,
      kinds: b.kinds === 'down' ? 'down' : 'both',
      quiet: b.quiet !== false,
      sens: SENSITIVITY[b.sens] ? b.sens : 'normal',
      notified: prev ? prev.notified : {}, lastAt: prev ? prev.lastAt : 0,
      created: prev ? prev.created : Date.now()
    };
    await env.SUBS.put(key, JSON.stringify(rec), { expirationTtl: SUB_TTL_SEC });
    return json({ ok: true }, 200, cors);
  }
  if (url.pathname === '/unsubscribe') {
    if (!b.endpoint || typeof b.endpoint !== 'string') return json({ error: 'bad endpoint' }, 400, cors);
    await env.SUBS.delete(await subKey(b.endpoint));
    return json({ ok: true }, 200, cors);
  }
  if (url.pathname === '/test') {
    if (!b.endpoint || typeof b.endpoint !== 'string') return json({ error: 'bad endpoint' }, 400, cors);
    const rec = await env.SUBS.get(await subKey(b.endpoint), 'json');
    if (!rec) return json({ error: 'not registered' }, 404, cors);
    const r = await sendPush(rec.subscription, { title: 'KIAZ｜テスト通知', body: '通知は正しく届いています。気圧が大きく下がりそうなときにお知らせします。', tag: 'kiaz-test', url: 'https://kiaz.rhiset.com/' }, env);
    return json({ ok: r === 'ok', result: r }, r === 'ok' ? 200 : 502, cors);
  }
  return json({ error: 'not found' }, 404, cors);
}

// ---------- 定期チェック ----------
export async function runCheck(env, nowMs = Date.now()) {
  const subs = [];
  let cursor;
  do {
    const page = await env.SUBS.list({ prefix: 'sub:', cursor });
    for (const k of page.keys) subs.push(k.name);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  const cache = new Map();
  let fetches = 0, sent = 0;
  for (const name of subs) {
    const rec = await env.SUBS.get(name, 'json');
    if (!rec) continue;
    if (rec.quiet !== false && isQuietHour(nowMs)) continue;   // 夜間は送らない（次の確認で、まだ該当すれば通知）
    const ck = `${rec.lat},${rec.lon}`;
    if (!cache.has(ck)) {
      if (fetches >= MAX_FORECAST_FETCHES) continue;   // 次回に持ち越し
      fetches++;
      try { cache.set(ck, await fetchForecast(rec.lat, rec.lon)); } catch (e) { cache.set(ck, null); }
    }
    const items = cache.get(ck);
    if (!items) continue;

    const ev = pickAlert(findEvents(items, nowMs, rec.sens), nowMs, rec.minLevel, rec.kinds);
    if (!ev) continue;
    const dedupe = `${ymdJst(ev.start)}-${ev.kind}-L${ev.maxLevel}`;
    if ((rec.notified || {})[dedupe]) continue;
    if (nowMs - (rec.lastAt || 0) < COOLDOWN_MS) continue;

    const place = rec.name ? `（${rec.name}）` : '';
    const r = await sendPush(rec.subscription, {
      title: `KIAZ｜${LEVEL_NAME[ev.maxLevel]}の気圧${ev.kind === 'up' ? '上昇' : '低下'}が見込まれます`,
      body: `${fmtJst(ev.start)}〜${fmtJst(ev.end)}ごろ／${ev.startP.toFixed(1)}→${ev.endP.toFixed(1)} hPa${place}。早めの休息や予定の調整の目安にどうぞ。`,
      tag: 'kiaz-alert', url: 'https://kiaz.rhiset.com/'
    }, env);
    if (r === 'gone') { await env.SUBS.delete(name); continue; }
    if (r === 'ok') {
      const notified = Object.assign({}, rec.notified);
      notified[dedupe] = nowMs;
      const keys = Object.keys(notified).sort().slice(-10);
      rec.notified = Object.fromEntries(keys.map(k => [k, notified[k]]));
      rec.lastAt = nowMs;
      await env.SUBS.put(name, JSON.stringify(rec), { expirationTtl: SUB_TTL_SEC });
      sent++;
    }
  }
  return { subs: subs.length, sent };
}

export default {
  fetch: (req, env) => handleRequest(req, env),
  scheduled: (event, env, ctx) => { ctx.waitUntil(runCheck(env)); }
};
