// QR queue demo. The queue lives in memory, so a restart brings back the sample data.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');

// Local settings. On Render there is no .env file, so this is skipped.
try { process.loadEnvFile(path.join(__dirname, '.env')); } catch { /* no .env file */ }

const PORT = process.env.PORT || 4300;
const STAFF_PIN = process.env.STAFF_PIN;
if (!STAFF_PIN) {
  console.error('Set STAFF_PIN first: in the .env file on a laptop, or in Environment on Render.');
  process.exit(1);
}
const SALON = 'Deep Unisex Salon';
const CHAIRS = 2;
const ALERT_AT = 2; // ask the customer to come back when this many people are ahead
const MOVE_BACK = 2; // places a customer loses when they miss their turn
const MAX_MISSED = 2; // missed turns before they leave the queue
const SERVICES = { Haircut: 30, Beard: 15, 'Hair colour': 60, Facial: 45 }; // minutes

let queue = [];
let nextToken = 1;
let seatNo = 0; // order in which customers sat down

function add(name, phone, service, extra = {}) {
  const c = {
    id: crypto.randomBytes(9).toString('base64url'),
    token: nextToken++, name, phone, service,
    status: 'waiting', sample: false, messaged: false, missed: 0, seat: 0, ...extra,
  };
  queue.push(c);
  return c;
}

function reset() {
  queue = [];
  nextToken = 1;
  const s = (name, service, status = 'waiting') => add(name, '', service, { sample: true, status, seat: status === 'chair' ? ++seatNo : 0 });
  s('Rohan', 'Haircut', 'chair');
  s('Sneha', 'Facial', 'chair');
  s('Amit', 'Beard');
  s('Priya', 'Haircut');
  s('Vikas', 'Beard');
  s('Neha', 'Haircut');
  s('Sagar', 'Beard');
}
reset();

const waiting = () => queue.filter((c) => c.status === 'waiting');
const seated = () => queue.filter((c) => c.status === 'chair').sort((a, b) => a.seat - b.seat);
function seatFirst() {
  const c = waiting()[0];
  if (c) { c.status = 'chair'; c.seat = ++seatNo; }
}
const waitFor = (ahead) => {
  const mins = ahead.reduce((t, c) => t + SERVICES[c.service], 0) / CHAIRS;
  return Math.ceil(mins / 5) * 5;
};

function next() {
  const inChair = seated();
  if (inChair.length >= CHAIRS || !waiting().length) {
    if (inChair[0]) inChair[0].status = 'done';
  }
  seatFirst();
}

// The customer was called but is not in the salon: seat the next person,
// then put this one a few places back. After too many misses they leave the queue.
function notHere(id) {
  const c = queue.find((x) => x.id === id && x.status === 'chair');
  if (!c) return;
  c.missed += 1;
  c.messaged = false;
  c.status = 'removed';
  seatFirst();
  if (c.missed >= MAX_MISSED) return;
  queue.splice(queue.indexOf(c), 1);
  const after = waiting()[MOVE_BACK - 1];
  if (after) queue.splice(queue.indexOf(after) + 1, 0, c);
  else queue.push(c);
  c.status = 'waiting';
}

// Shared by the QR form and the staff "Add customer" form.
function tryAdd(b, phoneNeeded) {
  const name = String(b.name || '').trim().slice(0, 40);
  const phone = String(b.phone || '').replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
  if (!name) return { code: 400, error: 'Please enter a name.' };
  if ((phoneNeeded || phone) && !/^[6-9]\d{9}$/.test(phone)) return { code: 400, error: 'Please enter a 10-digit mobile number.' };
  if (!Object.hasOwn(SERVICES, b.service)) return { code: 400, error: 'Please choose a service.' };
  if (phone && queue.some((c) => c.phone === phone && (c.status === 'waiting' || c.status === 'chair'))) {
    return { code: 409, error: 'This number is already in the queue. Please ask at the counter.' };
  }
  if (waiting().length >= 100) return { code: 429, error: 'The queue is full. Please ask at the counter.' };
  return { customer: add(name, phone, b.service) };
}

function staffView() {
  const w = waiting();
  const show = (c, i) => ({
    id: c.id, token: c.token, name: c.name, phone: c.phone, service: c.service,
    sample: c.sample, messaged: c.messaged, missed: c.missed, wait: waitFor(w.slice(0, i)), alert: i <= ALERT_AT,
  });
  return {
    salon: SALON,
    services: Object.keys(SERVICES),
    chairs: seated().map((c) => ({ id: c.id, name: c.name, service: c.service, missed: c.missed })),
    waiting: w.map(show),
  };
}

function ticketView(c) {
  const w = waiting();
  const ahead = c.status === 'waiting' ? w.indexOf(c) : 0;
  return {
    salon: SALON, token: c.token, name: c.name, service: c.service, status: c.status, missed: c.missed,
    ahead, wait: waitFor(w.slice(0, ahead)), comeBack: c.status === 'waiting' && ahead <= ALERT_AT,
  };
}

// Slow down PIN guessing: 10 wrong tries locks staff login for a minute.
let wrong = 0;
let lockedUntil = 0;
function checkPin(req) {
  if (Date.now() < lockedUntil) return false;
  const given = crypto.createHash('sha256').update(String(req.headers['x-pin'] || '')).digest();
  const ok = crypto.timingSafeEqual(given, crypto.createHash('sha256').update(STAFF_PIN).digest());
  if (ok) wrong = 0;
  else if (++wrong >= 10) { wrong = 0; lockedUntil = Date.now() + 60000; }
  return ok;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (d) => { s += d; if (s.length > 5000) { reject(new Error('too big')); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

const json = (res, code, data) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
};

const PAGES = { '/': 'join.html', '/ticket': 'ticket.html', '/staff': 'staff.html', '/qr': 'qr.html', '/style.css': 'style.css' };

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  if (req.method === 'GET' && PAGES[p]) {
    const type = p.endsWith('.css') ? 'text/css' : 'text/html';
    res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(fs.readFileSync(path.join(__dirname, 'public', PAGES[p])));
  }
  if (req.method === 'GET' && p === '/qr.svg') {
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0];
    const svg = await QRCode.toString(`${proto}://${req.headers.host}/`, { type: 'svg', margin: 1 });
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
    return res.end(svg);
  }
  if (req.method === 'GET' && p === '/api/info') {
    const w = waiting();
    return json(res, 200, { salon: SALON, services: SERVICES, waiting: w.length, wait: waitFor(w) });
  }
  if (req.method === 'POST' && p === '/api/join') {
    const r = tryAdd(await readBody(req), true);
    return r.error ? json(res, r.code, { error: r.error }) : json(res, 200, { id: r.customer.id });
  }
  if (req.method === 'GET' && p === '/api/ticket') {
    const c = queue.find((x) => x.id === url.searchParams.get('id'));
    return c ? json(res, 200, ticketView(c)) : json(res, 404, { error: 'not found' });
  }
  if (p.startsWith('/api/staff')) {
    if (!checkPin(req)) return json(res, 401, { error: 'Wrong PIN. Please try again.' });
    if (req.method === 'POST') {
      if (p === '/api/staff/next') next();
      else if (p === '/api/staff/nothere') notHere((await readBody(req)).id);
      else if (p === '/api/staff/add') {
        const r = tryAdd(await readBody(req), false);
        if (r.error) return json(res, r.code, { error: r.error });
        const ahead = waiting().slice(0, -1);
        return json(res, 200, { ...staffView(), added: { name: r.customer.name, number: ahead.length + 1, wait: waitFor(ahead) } });
      }
      else if (p === '/api/staff/reset') reset();
      else if (p === '/api/staff/messaged') {
        const { id } = await readBody(req);
        const c = queue.find((x) => x.id === id);
        if (c) c.messaged = true;
      } else return json(res, 404, { error: 'not found' });
    }
    return json(res, 200, staffView());
  }
  json(res, 404, { error: 'not found' });
}

http.createServer((req, res) => {
  handle(req, res).catch(() => { if (!res.headersSent) json(res, 400, { error: 'Something went wrong. Please try again.' }); });
}).listen(PORT, () => console.log(`Salon queue demo: http://localhost:${PORT}  (staff: /staff, QR poster: /qr)`));
