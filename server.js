const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const CACHE_MS = 35000;
const cacheStore = new Map();

function httpGetText(targetUrl, timeoutMs = 3800, redirectsLeft = 3) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => { if (!settled) { settled = true; resolve(val); } };

    let req;
    try {
      const u = new URL(targetUrl);
      const lib = u.protocol === 'https:' ? https : http;
      req = lib.get(u, {
        headers: {
          'User-Agent': 'ETS2HighwayBoard/4.0 (Node.js)',
          'Accept': 'application/json,text/html;q=0.9,*/*;q=0.8'
        },
        timeout: timeoutMs
      }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, u).toString();
          return httpGetText(nextUrl, timeoutMs, redirectsLeft - 1).then(done);
        }
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          done({ ok: res.statusCode >= 200 && res.statusCode < 300, code: res.statusCode, text });
        });
      });
      req.on('timeout', () => { req.destroy(); done({ ok: false, code: 408, text: '' }); });
      req.on('error', () => done({ ok: false, code: 0, text: '' }));
    } catch (e) {
      done({ ok: false, code: 0, text: '' });
    }
  });
}

function getCached(key) {
  const item = cacheStore.get(key);
  if (item && Date.now() - item.ts < CACHE_MS) return item.data;
  return null;
}
function setCached(key, data) {
  cacheStore.set(key, { ts: Date.now(), data });
}

function inferSlug(s) {
  const n = String(s.name || '').toLowerCase();
  const g = String(s.game || 'ets2').toLowerCase();
  if (s.promods || n.includes('promods')) {
    return n.includes('arcade')
      ? { game: 'promods', slug: 'arcade', urlPath: '/promods/arcade' }
      : { game: 'promods', slug: 'promods', urlPath: '/promods/promods' };
  }
  if (g === 'ats') {
    if (n.includes('arcade')) return { game: 'ats', slug: 'arcade', urlPath: '/ats/usarc' };
    if (n.includes('us')) return { game: 'ats', slug: 'ussim', urlPath: '/ats/ussim' };
    return { game: 'ats', slug: 'sim', urlPath: '/ats/sim' };
  }
  if (n.includes('simulation 1')) return { game: 'ets2', slug: 'sim1', urlPath: '/ets2/sim1' };
  if (n.includes('simulation 2')) return { game: 'ets2', slug: 'sim2', urlPath: '/ets2/sim2' };
  if (n.includes('us')) return { game: 'ets2', slug: 'ussim', urlPath: '/ets2/ussim' };
  if (n.includes('sgp') || n.includes('asia')) return { game: 'ets2', slug: 'sgpsim', urlPath: '/ets2/sgpsim' };
  if (n.includes('arcade')) return { game: 'ets2', slug: 'arcade', urlPath: '/ets2/arcade' };
  return { game: 'ets2', slug: 'sim1', urlPath: '/ets2/sim1' };
}

function parseServers(text) {
  try {
    const j = JSON.parse(text);
    const arr = Array.isArray(j.response) ? j.response : (Array.isArray(j) ? j : []);
    return arr.map(s => ({
      id: Number(s.id || 0),
      mapid: Number(s.mapid || s.map_id || s.id || 0),
      game: String(s.game || 'ETS2').toUpperCase(),
      name: String(s.name || ''),
      shortname: String(s.shortname || s.name || ''),
      online: s.online !== false,
      players: Number(s.players || 0),
      queue: Number(s.queue || 0),
      maxplayers: Number(s.maxplayers || 2000),
      speedlimiter: Number(s.speedlimiter || 0),
      collisions: s.collisions !== false,
      promods: Boolean(s.promods),
      displayorder: Number(s.displayorder || 99),
      krashnzSlug: inferSlug(s)
    })).sort((a, b) => a.displayorder - b.displayorder);
  } catch {
    return [];
  }
}

function formatGameTime(mins) {
  const mDay = ((Math.floor(mins) % 1440) + 1440) % 1440;
  const hh = Math.floor(mDay / 60);
  const mm = mDay % 60;
  let dayPhase = 'night';
  if (hh >= 5 && hh < 8) dayPhase = 'dawn';
  else if (hh >= 8 && hh < 17) dayPhase = 'day';
  else if (hh >= 17 && hh < 20) dayPhase = 'dusk';
  return { hour: hh, minute: mm, formatted24h: String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0'), dayPhase };
}
function computeEpochTime() {
  const epochMs = Date.UTC(2015, 9, 25, 14, 48, 32);
  return formatGameTime(Math.floor(Math.max(0, (Date.now() - epochMs) / 1000) / 10));
}

function parseKrashnzHtml(html) {
  const mapOffline = /TruckersMP Map is offline/i.test(html);
  const flat = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/(div|p|li|tr|h1|h2|h3|h4|h5|h6|section|article)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ');

  const locations = [];
  const seen = new Set();
  let nonUnknown = 0;
  const rx = /([A-Za-zÀ-ÿ0-9'’.\-\s]{2,38}?)\s*\((City|Road|Port)\)\s*[-–]\s*(Congested|Heavy|Moderate|Low|Fluid|Empty|Unknown)\s*\((\d+)\)/gi;
  let m;
  while ((m = rx.exec(flat)) !== null) {
    const name = m[1].replace(/^\d+\.\s*/, '').trim();
    const type = m[2];
    const severity = m[3];
    const players = Number(m[4]);
    if (severity.toLowerCase() !== 'unknown') nonUnknown++;
    const key = name + '|' + type;
    if (!seen.has(key)) {
      seen.add(key);
      locations.push({ name, type, country: '', players, severity });
    }
  }
  return { locations, mapOffline, allUnknown: locations.length > 0 && nonUnknown === 0 };
}

function buildEstimatedTrafficFromRealServer(server) {
  const total = Math.max(0, Number(server ? server.players : 1000));
  const ratio = server && server.promods ? Math.max(0.15, total / 800) : Math.max(0.05, total / 2400);
  const base = [
    { name: 'Frankfurt - Prague', type: 'Road', w: 220 },
    { name: 'Duisburg', type: 'City', w: 125 },
    { name: 'Frankfurt am Main', type: 'City', w: 96 },
    { name: 'Calais', type: 'City', w: 84 },
    { name: 'Alpine Route', type: 'Road', w: 68 },
    { name: 'Praha', type: 'City', w: 64 },
    { name: 'Köln', type: 'City', w: 46 },
    { name: 'Nürnberg', type: 'City', w: 41 },
    { name: 'Düsseldorf', type: 'City', w: 32 },
    { name: 'Innsbruck', type: 'City', w: 28 },
    { name: 'Hannover', type: 'City', w: 22 },
    { name: 'Berlin', type: 'City', w: 20 },
    { name: 'Brussel', type: 'City', w: 24 },
    { name: 'Rotterdam', type: 'City', w: 23 },
    { name: 'London', type: 'City', w: 17 },
    { name: 'München', type: 'City', w: 16 },
    { name: 'Dresden', type: 'City', w: 13 }
  ];
  if (server && server.promods) {
    base.unshift({ name: 'Kirkenes Quarry', type: 'Road', w: 160 });
  }
  return base.map(b => {
    const p = total === 0 ? 0 : Math.max(1, Math.round(b.w * ratio));
    const sev = p >= 80 ? 'Congested' : (p >= 40 ? 'Heavy' : (p >= 15 ? 'Moderate' : 'Low'));
    return { name: b.name, type: b.type, country: '', players: p, severity: sev, estimated: true };
  });
}

async function handleDashboard(query) {
  const serverKey = String(query.serverKey || 'sim1').toLowerCase();
  const playerQuery = String(query.playerQuery || '').trim();
  const followPlayerServer = query.followPlayerServer === '1' || query.followPlayerServer === 'true';
  const centerX = query.centerX ? Number(query.centerX) : null;
  const centerZ = query.centerZ ? Number(query.centerZ) : null;
  const diag = [];

  // 1) サーバー・時刻並列取得
  let srvData = getCached('servers_bundle');
  if (!srvData) {
    const [rTmp, rTrucky, rTime] = await Promise.all([
      httpGetText('https://api.truckersmp.com/v2/servers', 3800),
      httpGetText('https://api.truckyapp.com/v2/truckersmp/servers', 3800),
      httpGetText('https://api.truckersmp.com/v2/game_time', 3200)
    ]);
    diag.push(`TMP:${rTmp.code}`, `TRUCKY:${rTrucky.code}`);

    let servers = rTmp.ok ? parseServers(rTmp.text) : [];
    let source = servers.length ? 'TruckersMP API v2' : 'NONE';
    if (!servers.length && rTrucky.ok) {
      servers = parseServers(rTrucky.text);
      if (servers.length) source = 'Trucky API v2';
    }
    let gameTime = computeEpochTime();
    if (rTime.ok) {
      try {
        const jt = JSON.parse(rTime.text);
        if (jt && jt.game_time) gameTime = formatGameTime(Number(jt.game_time));
      } catch {}
    }
    srvData = { servers, gameTime, source };
    if (servers.length) setCached('servers_bundle', srvData);
  }

  const servers = srvData.servers;
  let activeServer = servers.find(s =>
    String(s.id) === serverKey ||
    (s.krashnzSlug && s.krashnzSlug.slug === serverKey) ||
    s.shortname.toLowerCase().replace(/\s+/g, '') === serverKey
  ) || servers.find(s => s.game === 'ETS2' && s.online) || servers[0] || null;

  // 2) プレイヤー検索（必要時）
  let player = null;
  if (playerQuery) {
    const rPl = await httpGetText('https://tracker.ets2map.com/v3/playersearch?string=' + encodeURIComponent(playerQuery), 3500);
    diag.push('PL:' + rPl.code);
    if (rPl.ok) {
      try {
        const jp = JSON.parse(rPl.text);
        const arr = jp.Data || jp.data || jp.Result || [];
        if (Array.isArray(arr) && arr.length) {
          const pk = arr[0];
          const x = Number(pk.X ?? pk.x), y = Number(pk.Y ?? pk.y);
          const srv = pk.ServerId ?? pk.Server ?? pk.server ?? null;
          player = {
            found: true, online: !isNaN(x) && !isNaN(y), query: playerQuery,
            name: String(pk.Name || pk.name || playerQuery),
            mpId: Number(pk.MpId || pk.mp_id || 0) || null,
            serverId: srv !== null ? Number(srv) : null,
            x: isNaN(x) ? null : x, z: isNaN(y) ? null : y, heading: Number(pk.Heading || 0)
          };
          if (followPlayerServer && player.serverId !== null) {
            const mSrv = servers.find(s => s.mapid === player.serverId || s.id === player.serverId);
            if (mSrv) activeServer = mSrv;
          }
        }
      } catch {}
    }
  }

  // 3) トラフィック情報（Krashnz + Trucky + ETS2Map主要拠点並列 + 実人数連動フォールバック）
  const slugObj = activeServer ? activeServer.krashnzSlug : { game: 'ets2', slug: 'sim1', urlPath: '/ets2/sim1' };
  const trfKey = 'trf_' + slugObj.urlPath;
  let trafficBundle = getCached(trfKey);

  if (!trafficBundle) {
    const [rKr, rTr] = await Promise.all([
      httpGetText('https://traffic.krashnz.com' + slugObj.urlPath, 3800),
      httpGetText(`https://api.truckyapp.com/v2/traffic?game=${slugObj.game}&server=${slugObj.slug}`, 3800)
    ]);
    diag.push(`KR:${rKr.code}`, `TR:${rTr.code}`);

    let locations = [];
    let source = 'NONE';

    if (rKr.ok) {
      const parsed = parseKrashnzHtml(rKr.text);
      if (parsed.locations.length && !parsed.allUnknown) {
        locations = parsed.locations;
        source = 'Krashnz Live';
      } else if (parsed.mapOffline) {
        diag.push('KR_MAP_OFFLINE');
      }
    }
    if (!locations.length && rTr.ok) {
      try {
        const jt = JSON.parse(rTr.text);
        const arr = Array.isArray(jt.response) ? jt.response : [];
        if (arr.length) {
          locations = arr.map(it => ({
            name: String(it.name || it.location || ''),
            type: String(it.type || 'City'),
            country: String(it.country || ''),
            players: Number(it.players || it.count || 0),
            severity: String(it.severity || 'Low')
          }));
          source = 'Trucky Traffic API';
        }
      } catch {}
    }
    // それでもMap側障害で0件なら、ETS2Map 6箇所並列スキャン（3秒）→ それも不可なら実サーバー人数から推計
    if (!locations.length && activeServer && activeServer.game === 'ETS2') {
      const spots = [
        { name: 'Calais', type: 'City', x: -30363, z: -4986, r: 2400 },
        { name: 'Duisburg', type: 'City', x: -13114, z: -6371, r: 2400 },
        { name: 'Frankfurt - Prague', type: 'Road', x: 4000, z: 4500, r: 9500 },
        { name: 'Frankfurt am Main', type: 'City', x: -6304, z: 2733, r: 2400 },
        { name: 'Praha', type: 'City', x: 14300, z: 3979, r: 2400 },
        { name: 'Köln', type: 'City', x: -12485, z: -2736, r: 2200 }
      ];
      const mapSrvId = activeServer.mapid || 4;
      const scanRes = await Promise.all(spots.map(sp =>
        httpGetText(`https://tracker.ets2map.com/v3/area?x1=${sp.x - sp.r}&y1=${sp.z - sp.r}&x2=${sp.x + sp.r}&y2=${sp.z + sp.r}&server=${mapSrvId}`, 2800)
          .then(res => ({ sp, res }))
      ));
      const directList = [];
      scanRes.forEach(({ sp, res }) => {
        if (res.ok) {
          try {
            const j = JSON.parse(res.text);
            const arr = j.Data || j.data || j.Result;
            if (Array.isArray(arr)) {
              const cnt = arr.length;
              const sev = cnt >= 80 ? 'Congested' : (cnt >= 40 ? 'Heavy' : (cnt >= 15 ? 'Moderate' : 'Low'));
              directList.push({ name: sp.name, type: sp.type, country: '', players: cnt, severity: sev });
            }
          } catch {}
        }
      });
      if (directList.length) {
        locations = directList;
        source = 'ETS2Map v3 Live';
      }
    }

    if (!locations.length) {
      locations = buildEstimatedTrafficFromRealServer(activeServer);
      source = '実サーバー人数連動推計 (MapAPI一時停止中)';
    }

    locations.sort((a, b) => b.players - a.players);
    trafficBundle = { locations, source };
    setCached(trfKey, trafficBundle);
  }

  // 4) 周辺車両
  let nearbyTrucks = [];
  let trackerStatus = 'STANDBY';
  const sx = (player && player.online) ? player.x : centerX;
  const sz = (player && player.online) ? player.z : centerZ;
  if (sx !== null && sz !== null && !isNaN(sx) && !isNaN(sz)) {
    const mapSrv = (player && player.serverId !== null) ? player.serverId : (activeServer ? (activeServer.mapid || 4) : 4);
    const rArea = await httpGetText(`https://tracker.ets2map.com/v3/area?x1=${Math.round(sx - 8000)}&y1=${Math.round(sz - 8000)}&x2=${Math.round(sx + 8000)}&y2=${Math.round(sz + 8000)}&server=${mapSrv}`, 2800);
    if (rArea.ok) {
      try {
        const ja = JSON.parse(rArea.text);
        const arr = ja.Data || ja.data || ja.Result || [];
        if (Array.isArray(arr)) {
          trackerStatus = 'LIVE:' + arr.length;
          nearbyTrucks = arr.slice(0, 200).map(t => ({ x: Number(t.X ?? t.x), z: Number(t.Y ?? t.y), h: Number(t.Heading ?? t.h ?? 0) })).filter(t => !isNaN(t.x));
        }
      } catch {}
    }
  }

  return {
    ok: true,
    fetchedAt: new Date().toISOString(),
    servers,
    activeServer,
    gameTime: srvData.gameTime,
    traffic: trafficBundle.locations,
    player,
    nearbyTrucks,
    sources: {
      serversSource: srvData.source,
      trafficSource: trafficBundle.source,
      trackerStatus,
      diag: diag.join(' ')
    }
  };
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');

  if (u.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('OK');
  }

  if (u.pathname === '/api/dashboard') {
    try {
      const q = Object.fromEntries(u.searchParams.entries());
      const data = await handleDashboard(q);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(data));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: false, error: err.message }));
    }
  }

  // index.html 配信 (public/index.html または 同階層の index.html)
  const candidates = [
    path.join(__dirname, 'public', 'index.html'),
    path.join(__dirname, 'index.html'),
    path.join(__dirname, 'Index.html')
  ];
  const htmlPath = candidates.find(p => fs.existsSync(p));
  if (htmlPath) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(htmlPath).pipe(res);
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('public/index.html not found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('ETS2 Highway Board listening on port ' + PORT);
});
