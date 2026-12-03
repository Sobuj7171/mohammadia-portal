// Mohammadia Enterprise Portal — Cloudflare Worker
// Serves static assets from [assets] binding + JSON API backed by D1 + R2.

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' }
});

async function readBody(req) {
  const ct = req.headers.get('Content-Type') || '';
  if (ct.includes('application/json')) return await req.json();
  return Object.fromEntries((await req.text()).split('&').filter(Boolean).map(kv => { const [k, v] = kv.split('='); return [decodeURIComponent(k), decodeURIComponent(v || '')]; }));
}

function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000, toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ---- auth: client sends emp credentials in header (session token = base64 JSON) ----
function parseAuth(req) {
  const h = req.headers.get('X-Session');
  if (!h) return null;
  try { return JSON.parse(atob(h)); } catch { return null; }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': '*', 'Access-Control-Allow-Headers': '*' } });

    // ---- API ----
    if (path.startsWith('/api/')) {
      try { return await handleApi(request, env, url, path); }
      catch (e) { return json({ error: e.message }, 500); }
    }

    // ---- Photos from R2 ----
    if (path.startsWith('/photo/')) {
      const key = decodeURIComponent(path.slice(7));
      const obj = await env.ATTENDANCE_PHOTOS.get(key);
      if (!obj) return new Response('Not found', { status: 404 });
      return new Response(obj.body, { headers: { 'Content-Type': obj.httpMetadata?.contentType || 'image/jpeg', 'Cache-Control': 'public, max-age=86400' } });
    }

    // ---- Static assets ([assets] binding) ----
    if (env.ASSETS) {
      const assetResp = await env.ASSETS.fetch(request);
      if (assetResp.status !== 404) return noStoreHtml(assetResp);
    }
    // Root route fallback: serve public/index.html
    const fallback = env.ASSETS ? await env.ASSETS.fetch(new Request(new URL('/index.html', request.url), request)) : null;
    if (fallback && fallback.status === 200) return noStoreHtml(fallback);
    return new Response('Mohammadia Portal Worker running. Add [assets] binding for the UI.', { headers: { 'Content-Type': 'text/plain' } });
  }
};

function noStoreHtml(response) {
  const headers = new Headers(response.headers);
  if ((headers.get('Content-Type') || '').includes('text/html')) {
    headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    headers.set('CDN-Cache-Control', 'no-store');
    headers.set('Cloudflare-CDN-Cache-Control', 'no-store');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

async function handleApi(request, env, url, path) {
  const db = env.DB;
  const session = parseAuth(request);
  const isSuper = session?.role === 'super_admin';
  const orgFilter = isSuper ? null : session?.org_id; // managers/employees limited to their org

  // ---------- LOGIN ----------
  if (path === '/api/login' && request.method === 'POST') {
    const { emp_code, pin } = await readBody(request);
    const u = await db.prepare(
      `SELECT u.*, o.name org_name, o.code org_code, o.theme_color org_theme, o.logo_key org_logo
       FROM users u JOIN organizations o ON o.id=u.org_id
       WHERE u.emp_code=? AND u.pin=? AND u.status='active'`).bind(emp_code, pin).first();
    if (!u) return json({ error: 'ভুল ইমপ্লয়ি কোড বা পিন' }, 401);
    await db.prepare(`SELECT 1 FROM location_pings WHERE 1=0`).first();
    const settings = await allSettings(db);
    return json({ user: u, settings, token: btoa(JSON.stringify({ uid: u.id, org_id: u.org_id, role: u.role })) });
  }

  // ---------- BRANDING / SETTINGS ----------
  if (path === '/api/settings' && request.method === 'GET') return json(await allSettings(db));
  if (path === '/api/settings' && request.method === 'PUT') {
    requireSuper(session);
    const body = await readBody(request);
    for (const [k, v] of Object.entries(body)) await db.prepare(`INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(k, String(v)).run();
    return json({ ok: true });
  }

  // ---------- ORGANIZATIONS (Super Admin) ----------
  if (path === '/api/orgs') {
    if (request.method === 'GET') { const r = await db.prepare(`SELECT * FROM organizations ORDER BY is_main DESC, id`).all(); return json(r.results); }
    if (request.method === 'POST') { requireSuper(session); const b = await readBody(request); await db.prepare(`INSERT INTO organizations(name,code,theme_color) VALUES(?,?,?)`).bind(b.name, b.code, b.theme_color || '#0f766e').run(); return json({ ok: true }); }
  }
  const orgM = path.match(/^\/api\/orgs\/(\d+)$/);
  if (orgM && request.method === 'PUT') { requireSuper(session); const b = await readBody(request); await db.prepare(`UPDATE organizations SET name=?, code=?, theme_color=?, updated_at=datetime('now') WHERE id=?`).bind(b.name, b.code, b.theme_color, orgM[1]).run(); return json({ ok: true }); }
  if (orgM && request.method === 'DELETE') { requireSuper(session); await db.prepare(`DELETE FROM organizations WHERE id=? AND is_main=0`).bind(orgM[1]).run(); return json({ ok: true }); }

  // ---------- USERS / EMPLOYEES ----------
  if (path === '/api/users') {
    if (request.method === 'GET') {
      const q = orgFilter ? db.prepare(`SELECT u.*, o.name org_name FROM users u JOIN organizations o ON o.id=u.org_id WHERE u.org_id=? ORDER BY u.id`).bind(orgFilter) : db.prepare(`SELECT u.*, o.name org_name FROM users u JOIN organizations o ON o.id=u.org_id ORDER BY u.org_id, u.id`);
      return json((await q.all()).results);
    }
    if (request.method === 'POST') {
      requireManager(session);
      const b = await readBody(request);
      const orgId = isSuper ? (b.org_id || session.org_id) : session.org_id;
      await db.prepare(`INSERT INTO users(org_id,emp_code,name,pin,role,phone,designation,basic_salary,joining_date) VALUES(?,?,?,?,?,?,?,?,?)`)
        .bind(orgId, b.emp_code, b.name, b.pin || '0000', b.role || 'employee', b.phone || '', b.designation || '', b.basic_salary || 0, b.joining_date || '').run();
      return json({ ok: true });
    }
  }
  const userM = path.match(/^\/api\/users\/(\d+)$/);
  if (userM && request.method === 'PUT') {
    requireManager(session);
    const b = await readBody(request);
    const u = await db.prepare(`SELECT * FROM users WHERE id=?`).bind(userM[1]).first();
    if (!u || (!isSuper && u.org_id !== session.org_id)) return json({ error: 'Forbidden' }, 403);
    await db.prepare(`UPDATE users SET name=?, pin=?, role=?, phone=?, designation=?, basic_salary=?, status=? WHERE id=?`)
      .bind(b.name ?? u.name, b.pin ?? u.pin, b.role ?? u.role, b.phone ?? u.phone, b.designation ?? u.designation, b.basic_salary ?? u.basic_salary, b.status ?? u.status, userM[1]).run();
    return json({ ok: true });
  }
  if (userM && request.method === 'DELETE') {
    requireSuper(session);
    await db.prepare(`DELETE FROM users WHERE id=? AND role!='super_admin'`).bind(userM[1]).run();
    return json({ ok: true });
  }

  // ---------- PROFILE PHOTO (R2) ----------
  const photoM = path.match(/^\/api\/users\/(\d+)\/photo$/);
  if (photoM) {
    const u = await db.prepare(`SELECT * FROM users WHERE id=?`).bind(photoM[1]).first();
    if (!u) return json({ error: 'Not found' }, 404);
    const self = session?.uid === u.id, allowed = self || isSuper || (session?.role === 'manager' && session.org_id === u.org_id);
    if (!allowed) return json({ error: 'Forbidden' }, 403);
    if (request.method === 'POST') {
      const { data, contentType } = await readBody(request); // base64 image
      const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
      const key = `profiles/${u.org_id}/${u.id}-${Date.now()}.jpg`;
      if (u.photo_key) await env.ATTENDANCE_PHOTOS.delete(u.photo_key).catch(() => {});
      await env.ATTENDANCE_PHOTOS.put(key, bytes, { httpMetadata: { contentType: contentType || 'image/jpeg' } });
      await db.prepare(`UPDATE users SET photo_key=? WHERE id=?`).bind(key, u.id).run();
      return json({ ok: true, key });
    }
    if (request.method === 'DELETE') {
      if (u.photo_key) await env.ATTENDANCE_PHOTOS.delete(u.photo_key).catch(() => {});
      await db.prepare(`UPDATE users SET photo_key=NULL WHERE id=?`).bind(u.id).run();
      return json({ ok: true });
    }
  }

  // ---------- ATTENDANCE 4-STEP ----------
  if (path === '/api/attendance' && request.method === 'POST') {
    const b = await readBody(request); // step, lat, lng, photo(base64), note, work_date
    const uid = session.uid;
    const settings = await allSettings(db);
    const offLat = parseFloat(settings.office_lat), offLng = parseFloat(settings.office_lng), radius = parseFloat(settings.geofence_radius_m || 500);
    const dist = (b.lat && b.lng) ? haversine(+b.lat, +b.lng, offLat, offLng) : 999999;
    const inFence = dist <= radius;
    const today = b.work_date || new Date().toISOString().slice(0, 10);

    const existing = await db.prepare(`SELECT * FROM attendance WHERE user_id=? AND work_date=?`).bind(uid, today).first();
    const photoKey = b.photo ? await savePhoto(env, session.org_id, `att-${b.step}`, b.photo) : null;
    const now = new Date().toISOString();

    if (!existing) {
      if (b.step !== 'check_in') return json({ error: 'আগে Check-in করতে হবে' }, 400);
      const lateMin = minutesLate(now, settings.late_threshold_min);
      const status = inFence ? (lateMin > 0 ? 'late' : 'present') : 'field';
      await db.prepare(`INSERT INTO attendance(org_id,user_id,work_date,check_in_at,check_in_lat,check_in_lng,check_in_photo,check_in_note,status) VALUES(?,?,?,?,?,?,?,?,?)`)
        .bind(session.org_id, uid, today, now, b.lat || null, b.lng || null, photoKey, b.note || '', status).run();
      return json({ ok: true, status, dist: Math.round(dist), inFence, lateMin });
    }
    if (existing.check_out_at) return json({ error: 'আজকের অ্যাটেন্ডেন্স সম্পন্ন' }, 400);
    const map = {
      lunch_out: 'lunch_out_at', lunch_in: 'lunch_in_at',
      check_out: ['check_out_at', 'check_out_lat', 'check_out_lng', 'check_out_photo', 'check_out_note']
    };
    if (b.step === 'lunch_out' && existing.lunch_out_at) return json({ error: 'ইতিমধ্যে করা হয়েছে' }, 400);
    if (b.step === 'lunch_in' && (!existing.lunch_out_at || existing.lunch_in_at)) return json({ error: 'লাঞ্চ-আউট আগে করুন' }, 400);
    if (b.step === 'check_out') {
      await db.prepare(`UPDATE attendance SET check_out_at=?, check_out_lat=?, check_out_lng=?, check_out_photo=?, check_out_note=? WHERE id=?`)
        .bind(now, b.lat || null, b.lng || null, photoKey, b.note || '', existing.id).run();
    } else {
      await db.prepare(`UPDATE attendance SET ${map[b.step]}=? WHERE id=?`).bind(now, existing.id).run();
    }
    return json({ ok: true, step: b.step, dist: Math.round(dist), inFence });
  }

  // attendance summary per date with status counts + detail lists
  if (path === '/api/attendance/summary' && request.method === 'GET') {
    const date = url.searchParams.get('date') || new Date().toISOString().slice(0, 10);
    const orgId = url.searchParams.get('org_id') || orgFilter;
    if (!orgId) return json({ error: 'org_id required' }, 400);
    const atts = (await db.prepare(`SELECT a.*, u.name, u.emp_code, u.photo_key FROM attendance a JOIN users u ON u.id=a.user_id WHERE a.org_id=? AND a.work_date=?`).bind(orgId, date).all()).results;
    const allUsers = (await db.prepare(`SELECT id FROM users WHERE org_id=? AND role='employee' AND status='active'`).bind(orgId).all()).results;
    const onLeave = (await db.prepare(`SELECT user_id FROM leaves WHERE org_id=? AND status='approved' AND from_date<=? AND to_date>=?`).bind(orgId, date, date).all()).results.map(l => l.user_id);
    const presentIds = new Set(atts.map(a => a.user_id));
    const absent = allUsers.filter(u => !presentIds.has(u.id) && !onLeave.includes(u.id));
    const byStatus = s => atts.filter(a => a.status === s);
    const detail = a => ({ ...a, maps: a.check_in_lat ? `https://www.google.com/maps?q=${a.check_in_lat},${a.check_in_lng}` : null });
    return json({
      date, counts: {
        present: byStatus('present').length, late: byStatus('late').length,
        field: byStatus('field').length, leave: onLeave.length, absent: absent.length
      },
      lists: {
        present: byStatus('present').map(detail), late: byStatus('late').map(detail),
        field: byStatus('field').map(detail), absent,
        leave: (await db.prepare(`SELECT l.*, u.name, u.emp_code FROM leaves l JOIN users u ON u.id=l.user_id WHERE l.org_id=? AND l.status='approved' AND l.from_date<=? AND l.to_date>=?`).bind(orgId, date, date).all()).results
      }
    });
  }

  if (path === '/api/attendance/me' && request.method === 'GET') {
    const r = await db.prepare(`SELECT * FROM attendance WHERE user_id=? ORDER BY work_date DESC LIMIT 60`).bind(session.uid).all();
    return json(r.results);
  }

  // ---------- LIVE GPS ----------
  if (path === '/api/ping' && request.method === 'POST') {
    const b = await readBody(request);
    await db.prepare(`INSERT INTO location_pings(org_id,user_id,lat,lng) VALUES(?,?,?,?)`).bind(session.org_id, session.uid, b.lat, b.lng).run();
    // keep last 500 per user
    await db.prepare(`DELETE FROM location_pings WHERE user_id=? AND id NOT IN (SELECT id FROM location_pings WHERE user_id=? ORDER BY id DESC LIMIT 500)`).bind(session.uid, session.uid).run();
    return json({ ok: true });
  }
  if (path === '/api/live' && request.method === 'GET') {
    const orgId = url.searchParams.get('org_id') || orgFilter;
    const since = new Date(Date.now() - 30 * 60000).toISOString();
    const r = await db.prepare(
      `SELECT p.user_id, u.name, u.emp_code, p.lat, p.lng, p.created_at,
        (SELECT photo_key FROM users WHERE id=p.user_id) photo_key
       FROM location_pings p JOIN users u ON u.id=p.user_id
       WHERE p.org_id=? AND p.created_at>=? GROUP BY p.user_id`).bind(orgId, since).all();
    return json(r.results.map(p => ({ ...p, maps: `https://www.google.com/maps?q=${p.lat},${p.lng}`, age_min: Math.round((Date.now() - new Date(p.created_at + 'Z')) / 60000) })));
  }

  // ---------- LEAVES ----------
  if (path === '/api/leaves') {
    if (request.method === 'GET') {
      const q = isSuper ? db.prepare(`SELECT l.*, u.name, u.emp_code, o.name org_name FROM leaves l JOIN users u ON u.id=l.user_id JOIN organizations o ON o.id=l.org_id ORDER BY l.id DESC LIMIT 100`)
        : db.prepare(`SELECT l.*, u.name, u.emp_code FROM leaves l JOIN users u ON u.id=l.user_id WHERE l.org_id=? ORDER BY l.id DESC LIMIT 100`).bind(session.org_id);
      return json((await q.all()).results);
    }
    if (request.method === 'POST') {
      const b = await readBody(request);
      await db.prepare(`INSERT INTO leaves(org_id,user_id,from_date,to_date,reason) VALUES(?,?,?,?,?)`).bind(session.org_id, session.uid, b.from_date, b.to_date, b.reason || '').run();
      return json({ ok: true });
    }
  }
  const leaveM = path.match(/^\/api\/leaves\/(\d+)\/(approve|reject)$/);
  if (leaveM && request.method === 'POST') {
    requireManager(session);
    await db.prepare(`UPDATE leaves SET status=? WHERE id=?`).bind(leaveM[2] === 'approve' ? 'approved' : 'rejected', leaveM[1]).run();
    return json({ ok: true });
  }

  // ---------- SALES & COMMISSION (Manager) ----------
  if (path === '/api/sales') {
    if (request.method === 'GET') {
      const q = isSuper ? db.prepare(`SELECT s.*, u.name, u.emp_code, o.name org_name FROM sales s JOIN users u ON u.id=s.user_id JOIN organizations o ON o.id=s.org_id ORDER BY s.id DESC LIMIT 200`)
        : db.prepare(`SELECT s.*, u.name, u.emp_code FROM sales s JOIN users u ON u.id=s.user_id WHERE s.org_id=? ORDER BY s.id DESC LIMIT 200`).bind(session.org_id);
      return json((await q.all()).results);
    }
    if (request.method === 'POST') {
      requireManager(session);
      const b = await readBody(request);
      const target = await db.prepare(`SELECT * FROM users WHERE id=?`).bind(b.user_id).first();
      if (!target || (!isSuper && target.org_id !== session.org_id)) return json({ error: 'Forbidden' }, 403);
      await db.prepare(`INSERT INTO sales(org_id,user_id,sale_date,amount,commission,note,created_by) VALUES(?,?,?,?,?,?,?)`)
        .bind(target.org_id, b.user_id, b.sale_date || new Date().toISOString().slice(0, 10), b.amount, b.commission || 0, b.note || '', session.uid).run();
      return json({ ok: true });
    }
  }
  const saleM = path.match(/^\/api\/sales\/(\d+)$/);
  if (saleM && request.method === 'DELETE') { requireManager(session); await db.prepare(`DELETE FROM sales WHERE id=?`).bind(saleM[1]).run(); return json({ ok: true }); }

  // ---------- PAYROLL ----------
  if (path === '/api/payroll/generate' && request.method === 'POST') {
    requireManager(session);
    const b = await readBody(request); // year, month, org_id
    const orgId = isSuper ? (b.org_id || 1) : session.org_id;
    const y = +b.year, m = +b.month;
    const days = new Date(y, m, 0).getDate();
    const from = `${y}-${String(m).padStart(2, '0')}-01`, to = `${y}-${String(m).padStart(2, '0')}-${days}`;
    const emps = (await db.prepare(`SELECT * FROM users WHERE org_id=? AND role IN ('employee','manager') AND status='active'`).bind(orgId).all()).results;
    for (const e of emps) {
      const comm = (await db.prepare(`SELECT COALESCE(SUM(commission),0) c FROM sales WHERE user_id=? AND sale_date BETWEEN ? AND ?`).bind(e.id, from, to).first()).c;
      const lateRows = await db.prepare(`SELECT check_in_at FROM attendance WHERE user_id=? AND work_date BETWEEN ? AND ? AND check_in_at IS NOT NULL`).bind(e.id, from, to).all();
      let lateDed = 0;
      const settings = await allSettings(db);
      const threshold = parseInt(settings.late_threshold_min || 10);
      const workStartMin = 10 * 60; // 10:00 default
      for (const r of lateRows.results) {
        const mins = new Date(r.check_in_at).getUTCHours() * 60 + new Date(r.check_in_at).getUTCMinutes();
        if (mins > workStartMin + threshold) lateDed += (mins - workStartMin) * (e.late_deduction_per_min || 1);
      }
      const net = (e.basic_salary || 0) + comm - lateDed - (b.other_deduction || 0);
      await db.prepare(`INSERT INTO payroll_slips(org_id,user_id,year,month,basic,commission,late_deduction,other_deduction,net_payable,paid_amount,status)
        VALUES(?,?,?,?,?,?,?,?,?,?, 'due')
        ON CONFLICT(user_id,year,month) DO UPDATE SET commission=excluded.commission, late_deduction=excluded.late_deduction, net_payable=excluded.net_payable`)
        .bind(orgId, e.id, y, m, e.basic_salary || 0, comm, lateDed, b.other_deduction || 0, net).run();
    }
    return json({ ok: true, count: emps.length });
  }

  if (path === '/api/payroll' && request.method === 'GET') {
    const y = url.searchParams.get('year'), m = url.searchParams.get('month');
    const q = isSuper
      ? db.prepare(`SELECT p.*, u.name, u.emp_code, u.photo_key, o.name org_name FROM payroll_slips p JOIN users u ON u.id=p.user_id JOIN organizations o ON o.id=p.org_id WHERE p.year=? AND p.month=? ORDER BY p.org_id, p.user_id`).bind(y, m)
      : db.prepare(`SELECT p.*, u.name, u.emp_code, u.photo_key FROM payroll_slips p JOIN users u ON u.id=p.user_id WHERE p.org_id=? AND p.year=? AND p.month=? ORDER BY p.user_id`).bind(session.org_id, y, m);
    return json((await q.all()).results);
  }

  const payM = path.match(/^\/api\/payroll\/(\d+)\/(pay|mark-paid)$/);
  if (payM && request.method === 'POST') {
    requireManager(session);
    const b = await readBody(request);
    await db.prepare(`UPDATE payroll_slips SET paid_amount=?, status=? WHERE id=?`)
      .bind(b.paid_amount ?? 0, (b.paid_amount ?? 0) >= 0 ? 'paid' : 'partial', payM[1]).run();
    return json({ ok: true });
  }

  // ---------- NOTICES / ROSTER ----------
  if (path === '/api/notices') {
    if (request.method === 'GET') {
      const q = orgFilter ? db.prepare(`SELECT * FROM notices WHERE org_id=? ORDER BY id DESC LIMIT 50`).bind(orgFilter) : db.prepare(`SELECT n.*, o.name org_name FROM notices n JOIN organizations o ON o.id=n.org_id ORDER BY n.id DESC LIMIT 50`);
      return json((await q.all()).results);
    }
    if (request.method === 'POST') { requireManager(session); const b = await readBody(request); await db.prepare(`INSERT INTO notices(org_id,title,body) VALUES(?,?,?)`).bind(session.org_id, b.title, b.body || '').run(); return json({ ok: true }); }
  }
  const noticeM = path.match(/^\/api\/notices\/(\d+)$/);
  if (noticeM && request.method === 'DELETE') { requireManager(session); await db.prepare(`DELETE FROM notices WHERE id=?`).bind(noticeM[1]).run(); return json({ ok: true }); }

  // ---------- ACCESS MATRIX ----------
  if (path === '/api/access-matrix' && request.method === 'GET') {
    return json({
      super_admin: ['সব Concern দেখা/পরিচালনা', 'Concern যোগ/এডিট/ডিলিট', 'Employee CRUD (সব)', 'Access Matrix', 'App Branding & Theme', 'Master Data Edit/Delete', 'Payroll Generate/Pay', 'Cleanup চালানো'],
      manager: ['নিজ Concern-এর Employee দেখা', 'Sales/Commission এন্ট্রি', 'Leave Approve', 'Payroll Generate/Pay (নিজ org)', 'Notice/Roster পোস্ট'],
      employee: ['নিজ Attendance', 'Leave আবেদন', 'নিজ Sales দেখা', 'নিজ Pay Slip (Print/WhatsApp)']
    });
  }

  // ---------- CLEANUP: 60+ দিনের পুরনো ছবি ডিলিট (ডাটা/পেয়রোল অক্ষত) ----------
  if (path === '/api/cleanup' && request.method === 'POST') {
    requireSuper(session);
    const settings = await allSettings(db);
    const days = parseInt(settings.cleanup_days || 60);
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    const rows = (await db.prepare(
      `SELECT DISTINCT photo_key k FROM (
         SELECT check_in_photo photo_key FROM attendance WHERE check_in_photo IS NOT NULL AND created_at < ?
         UNION ALL SELECT check_out_photo FROM attendance WHERE check_out_photo IS NOT NULL AND created_at < ?
         UNION ALL SELECT photo_key FROM users WHERE photo_key IS NOT NULL AND created_at < ?
       ) WHERE photo_key IS NOT NULL`).bind(cutoff, cutoff, cutoff).all()).results;
    let deleted = 0;
    for (const r of rows) {
      if (r.k) { try { await env.ATTENDANCE_PHOTOS.delete(r.k); deleted++; } catch {} }
    }
    await db.prepare(`INSERT INTO cleanup_log(deleted_count) VALUES(?)`).bind(deleted).run();
    return json({ ok: true, deleted_photos: deleted, days, note: 'শুধু ছবি ডিলিট হয়েছে — ডাটা ও Payroll অক্ষত আছে' });
  }

  if (path === '/api/cleanup/log' && request.method === 'GET') {
    requireSuper(session);
    return json((await db.prepare(`SELECT * FROM cleanup_log ORDER BY id DESC LIMIT 20`).all()).results);
  }

  return json({ error: 'Not found' }, 404);
}

async function allSettings(db) {
  const rows = (await db.prepare(`SELECT key, value FROM settings`).all()).results;
  return Object.fromEntries(rows.map(r => [r.key, r.value]));
}

async function savePhoto(env, orgId, prefix, base64) {
  const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
  const key = `att/${orgId}/${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.jpg`;
  await env.ATTENDANCE_PHOTOS.put(key, bytes, { httpMetadata: { contentType: 'image/jpeg' } });
  return key;
}

function minutesLate(isoTime, threshold) {
  const d = new Date(isoTime);
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  return Math.max(0, mins - 600 - parseInt(threshold || 10)); // work start 10:00 + threshold
}

function requireSuper(s) { if (s?.role !== 'super_admin') throw new Error('শুধু Super Admin পারবেন'); }
function requireManager(s) { if (!['super_admin', 'manager'].includes(s?.role)) throw new Error('শুধু Manager/Super Admin পারবেন'); }
