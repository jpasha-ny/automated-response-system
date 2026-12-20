const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
let nodemailer, ImapFlow, simpleParser;
try { nodemailer = require('nodemailer'); } catch {}
try { ({ ImapFlow } = require('imapflow')); } catch {}
try { ({ simpleParser } = require('mailparser')); } catch {}

const PORT = process.env.PORT || 3000;
const BUSINESS = process.env.BUSINESS_NAME || 'Your Business';
const PHONE = process.env.BUSINESS_PHONE || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const FORM_SECRET = process.env.FORM_SECRET || '';
const DATA = process.env.VERCEL ? '/tmp/db.json' : path.join(__dirname, 'data', 'db.json');

const starterRules = [
  {id:'price', name:'Price', keywords:['price','cost','how much','fee','charges'], reply:`Thank you for asking. The cost depends on the service and your coverage. Please share what you need and our team will confirm the estimate before you book. You can also call us at ${PHONE || '[phone]'}.`, urgent:false},
  {id:'appointment', name:'Appointment', keywords:['appointment','book','schedule','visit'], reply:'We would be happy to help you book. Please share your full name, phone number, preferred day and time, and the reason for your visit. Our team will confirm — please do not consider it booked until we confirm.', urgent:false},
  {id:'timings', name:'Timings', keywords:['timings','hours','open','close','when'], reply:'Our hours are [days and hours]. We are closed on [closed days]. To book, share your preferred day and time and we will confirm availability.', urgent:false},
  {id:'insurance', name:'Insurance', keywords:['insurance','coverage','plan','accept'], reply:`We work with [plans accepted]. Please share your provider, or call us at ${PHONE || '[phone]'} and our team will check your coverage before your visit.`, urgent:false},
  {id:'location', name:'Location', keywords:['location','address','parking','directions'], reply:'We are located at [full address]. Parking: [parking details]. Nearest transit: [transit details].', urgent:false},
  {id:'emergency', name:'Emergency', keywords:['emergency','pain','swelling','broken','bleeding','urgent'], reply:`We are sorry you are in pain. Please call us right away at ${PHONE || '[phone]'} so our team can help you quickly. If you have severe swelling, bleeding that will not stop, or trouble breathing or swallowing, seek urgent medical care immediately.`, urgent:true},
  {id:'cleaning', name:'Cleaning', keywords:['cleaning','checkup','exam','x-ray'], reply:'Thank you. A cleaning/checkup usually includes [what is included]. Please share your preferred day and time and whether you have insurance, and we will confirm availability and cost.', urgent:false},
  {id:'cancel', name:'Cancel/Reschedule', keywords:['cancel','reschedule','change appointment'], reply:'No problem. Please share your full name, current appointment date/time, and your preferred new day and time. Our team will confirm the change.', urgent:false},
];

function load() {
  try { return JSON.parse(fs.readFileSync(DATA, 'utf8')); }
  catch { return { rules: starterRules, inquiries: [], seenMessageIds: [], users: [] }; }
}
function save(db) {
  fs.mkdirSync(path.dirname(DATA), { recursive: true });
  fs.writeFileSync(DATA, JSON.stringify(db, null, 2));
}
let db = load();
if (!db.rules || !db.rules.length) { db.rules = starterRules; }
if (!db.users) db.users=[];
try{save(db)}catch{}

const mailConfigured = () => !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
const imapConfigured = () => !!(process.env.IMAP_HOST && process.env.IMAP_USER && process.env.IMAP_PASS);
function transporter() {
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 465),
    secure: Number(process.env.SMTP_PORT || 465) === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
  });
}
async function sendMail(to, subject, text) {
  if (!mailConfigured() || !nodemailer) return { sent:false, reason:'SMTP not configured (demo mode)' };
  await transporter().sendMail({
    from: `"${process.env.FROM_NAME || BUSINESS}" <${process.env.SMTP_USER}>`,
    to, subject, text
  });
  return { sent:true };
}

function matchRule(text) {
  const t = ' ' + String(text || '').toLowerCase() + ' ';
  // Urgent rules win first
  const sorted = [...db.rules].sort((a,b) => (b.urgent?1:0) - (a.urgent?1:0));
  for (const rule of sorted) {
    for (const kw of rule.keywords) {
      const k = kw.trim().toLowerCase(); if (!k) continue;
      const re = new RegExp('(^|[^a-z0-9])' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^a-z0-9]|$)', 'i');
      if (re.test(t)) return rule;
    }
  }
  return null;
}

async function addInquiry({ fromName='', fromEmail='', subject='', body='', source='form' }) {
  const rule = matchRule(subject + ' ' + body);
  const inquiry = {
    id: crypto.randomUUID(), createdAt: new Date().toISOString(), source,
    fromName, fromEmail, subject: subject || '(no subject)', body,
    status: 'awaiting_approval', urgent: !!(rule && rule.urgent),
    matchedRule: rule ? rule.name : null,
    draft: rule ? rule.reply : '',
    acknowledgment: `Thank you for contacting ${BUSINESS}. We received your message and our team will reply shortly during business hours.${PHONE ? ` If this is urgent, please call us at ${PHONE}.` : ''}`,
    ackSent: false, replySent: false
  };
  db.inquiries.unshift(inquiry); save(db);
  if (fromEmail) {
    try {
      const r = await sendMail(fromEmail, `Re: ${inquiry.subject}`, inquiry.acknowledgment);
      inquiry.ackSent = r.sent; inquiry.ackNote = r.reason || 'sent'; save(db);
    } catch (e) { inquiry.ackNote = 'ack failed: ' + e.message; save(db); }
  }
  return inquiry;
}

// ---- IMAP polling: real office inbox -> inquiries ----
async function pollInbox() {
  if (!imapConfigured() || !ImapFlow || !simpleParser) return;
  const client = new ImapFlow({
    host: process.env.IMAP_HOST, port: Number(process.env.IMAP_PORT || 993), secure: true,
    auth: { user: process.env.IMAP_USER, pass: process.env.IMAP_PASS }, logger: false
  });
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      for await (const msg of client.fetch({ seen: false }, { source: true, envelope: true })) {
        const parsed = await simpleParser(msg.source);
        const mid = parsed.messageId || String(msg.uid);
        if (db.seenMessageIds.includes(mid)) continue;
        db.seenMessageIds.push(mid); save(db);
        const from = parsed.from && parsed.from.value && parsed.from.value[0] || {};
        if (from.address && process.env.IMAP_USER && from.address.toLowerCase() === process.env.IMAP_USER.toLowerCase()) continue;
        await addInquiry({ fromName: from.name || '', fromEmail: from.address || '', subject: parsed.subject || '', body: parsed.text || '', source: 'email' });
      }
    } finally { lock.release(); }
    await client.logout();
  } catch (e) { console.error('IMAP poll error:', e.message); try { await client.logout(); } catch {} }
}
if (imapConfigured()) {
  pollInbox();
  setInterval(pollInbox, Math.max(30, Number(process.env.POLL_SECONDS || 60)) * 1000);
}

// ---- Web app ----
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));
const sessions = new Map();
const hashPw=(pw,salt)=>crypto.scryptSync(pw,salt,64).toString('hex');
function makeUser(username,password){const salt=crypto.randomBytes(16).toString('hex');return {username:username.toLowerCase(),salt,hash:hashPw(password,salt),approved:false,createdAt:new Date().toISOString()}}
function checkUser(u,password){try{return crypto.timingSafeEqual(Buffer.from(u.hash,'hex'),Buffer.from(hashPw(password,u.salt),'hex'))}catch{return false}}
function requireAdmin(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  if (!sessions.has(token)) return res.status(401).json({ error: 'Login required' });
  req.username=sessions.get(token); next();
}
app.get('/health', (req, res) => res.json({ ok:true, business:BUSINESS, emailSending:mailConfigured(), inboxWatching:imapConfigured() }));
app.post('/api/signup', (req, res) => {
  const username=String(req.body.username||'').trim().toLowerCase(), password=String(req.body.password||'');
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) return res.status(400).json({error:'Username: 3-30 letters, numbers, . _ -'});
  if (password.length<8) return res.status(400).json({error:'Password must be at least 8 characters.'});
  if (username==='admin' || db.users.find(u=>u.username===username)) return res.status(409).json({error:'Username already taken.'});
  db.users.push(makeUser(username,password)); save(db);
  res.json({pending:true,username,message:'Account created. Admin must approve you before you can log in.'});
});
app.post('/api/login', (req, res) => {
  const username=String(req.body.username||'admin').trim().toLowerCase(), password=String(req.body.password||'');
  let ok=false;
  if (username==='admin') ok=!!ADMIN_PASSWORD && password===ADMIN_PASSWORD;
  else { const u=db.users.find(x=>x.username===username); ok=!!u && checkUser(u,password);
    if (ok && !u.approved) return res.status(403).json({ error: 'Waiting for admin approval.' }); }
  if (!ok) return res.status(401).json({ error: 'Wrong username or password' });
  const token = crypto.randomUUID(); sessions.set(token,username); res.json({ token, username });
});
app.post('/api/change-password', requireAdmin, (req,res)=>{
  const current=String(req.body.currentPassword||''), next=String(req.body.newPassword||'');
  if (next.length<8) return res.status(400).json({error:'New password must be at least 8 characters.'});
  if (req.username==='admin') return res.status(400).json({error:'Admin password is set by the owner in hosting settings. Sign up for your own username to change password here.'});
  const u=db.users.find(x=>x.username===req.username);
  if(!u||!checkUser(u,current)) return res.status(401).json({error:'Current password is wrong.'});
  const nu=makeUser(u.username,next); u.salt=nu.salt; u.hash=nu.hash; save(db); res.json({ok:true});
});
app.get('/api/users', requireAdmin, (req,res)=>{
  if(req.username!=='admin') return res.status(403).json({error:'Admin only'});
  res.json({users:db.users.map(u=>({username:u.username,approved:!!u.approved,createdAt:u.createdAt}))});
});
app.post('/api/users/:username/approve', requireAdmin, (req,res)=>{
  if(req.username!=='admin') return res.status(403).json({error:'Admin only'});
  const u=db.users.find(x=>x.username===req.params.username.toLowerCase());
  if(!u) return res.status(404).json({error:'User not found'});
  u.approved=req.body.approved!==false; save(db); res.json({ok:true,username:u.username,approved:u.approved});
});
app.post('/api/logout', requireAdmin, (req,res)=>{sessions.delete((req.headers.authorization||'').replace('Bearer ',''));res.json({ok:true})});
// Public contact-form endpoint: POST {name,email,subject,message} with header x-form-secret if FORM_SECRET set
app.post('/api/inquiry', async (req, res) => {
  if (FORM_SECRET && req.headers['x-form-secret'] !== FORM_SECRET) return res.status(401).json({ error: 'Bad form secret' });
  const { name='', email='', subject='', message='' } = req.body || {};
  if (!message) return res.status(400).json({ error: 'message required' });
  const inquiry = await addInquiry({ fromName:name, fromEmail:email, subject, body:message, source:'contact-form' });
  res.json({ ok:true, id:inquiry.id, acknowledgment:inquiry.acknowledgment, ackSent:inquiry.ackSent });
});
app.get('/api/state', requireAdmin, (req, res) => res.json({ username:req.username, isAdmin:req.username==='admin', users:req.username==='admin'?db.users.map(u=>({username:u.username,approved:!!u.approved,createdAt:u.createdAt})):[], business:BUSINESS, phone:PHONE, emailSending:mailConfigured(), inboxWatching:imapConfigured(), rules:db.rules, inquiries:db.inquiries }));
app.put('/api/rules', requireAdmin, (req, res) => {
  if (!Array.isArray(req.body.rules)) return res.status(400).json({ error:'rules array required' });
  db.rules = req.body.rules; save(db); res.json({ ok:true });
});
app.post('/api/test', requireAdmin, async (req, res) => {
  const inquiry = await addInquiry({ fromName:'Test visitor', fromEmail:req.body.email || '', subject:req.body.subject || 'Test query', body:req.body.message || 'How much is a cleaning?', source:'test' });
  res.json({ ok:true, inquiry });
});
app.post('/api/inquiries/:id/approve', requireAdmin, async (req, res) => {
  const inquiry = db.inquiries.find(i => i.id === req.params.id);
  if (!inquiry) return res.status(404).json({ error:'Not found' });
  const text = (req.body && req.body.text) || inquiry.draft;
  if (!text) return res.status(400).json({ error:'Write a custom reply first.' });
  let result = { sent:false, reason:'No customer email on this inquiry' };
  if (inquiry.fromEmail) {
    try { result = await sendMail(inquiry.fromEmail, `Re: ${inquiry.subject}`, text); }
    catch (e) { return res.status(502).json({ error:'Email send failed: ' + e.message }); }
  }
  inquiry.draft = text; inquiry.status = 'replied'; inquiry.replySent = result.sent; inquiry.replyNote = result.reason || 'sent';
  inquiry.repliedAt = new Date().toISOString(); save(db);
  res.json({ ok:true, inquiry, emailSent:result.sent, note:result.reason || 'Reply emailed to customer.' });
});
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.listen(PORT, () => console.log(`${BUSINESS} automated response system on port ${PORT} | email sending: ${mailConfigured()} | inbox watching: ${imapConfigured()}`));
