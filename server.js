// server.js - سيرفر سودانا (تحقق واتساب فقط)
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const mongoose = require('mongoose');
const pino = require('pino');
const qrcodeTerminal = require('qrcode-terminal');
const QRCode = require('qrcode');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
} = require('@whiskeysockets/baileys');
const connectDB = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

connectDB();

app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// مجلد لحفظ الفيديوهات المرفوعة
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}
app.use('/uploads', express.static(uploadDir));

// إعداد multer لرفع الفيديوهات فقط
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase() || '.mp4';
    cb(null, 'vid_' + Date.now() + '_' + Math.round(Math.random() * 1e6) + ext);
  }
});

const allowedVideoExts = ['.mp4', '.webm', '.mov', '.mkv', '.avi', '.3gp', '.m4v'];
const upload = multer({
  storage,
  limits: { fileSize: 100 * 1024 * 1024 },
  fileFilter: function (req, file, cb) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const isVideoMime = (file.mimetype || '').startsWith('video/');
    if (isVideoMime || allowedVideoExts.includes(ext)) {
      return cb(null, true);
    }
    cb(new Error('الملف المرفوع يجب أن يكون فيديو فقط'));
  }
});

function hashPassword(password) {
  return crypto.createHash('sha256').update(String(password)).digest('hex');
}

function normalizePhone(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0') && digits.length === 10) {
    digits = '249' + digits.slice(1);
  }
  return digits;
}

function makeHandle(phone, name) {
  const cleanPhone = normalizePhone(phone);
  if (cleanPhone) {
    return '@sd_' + cleanPhone.slice(-6);
  }
  const base = String(name || 'user')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, 14);
  return '@' + (base || ('sodana_' + Math.floor(1000 + Math.random() * 9000)));
}

// === WhatsApp (Baileys) Session ===
let waSock = null;
let isWaReady = false;
let latestQrDataUrl = null;
let waStatus = 'initializing';
const waAuthDir = path.join(__dirname, 'wa_auth_info');

async function initWhatsApp() {
  try {
    waStatus = 'connecting';
    const { state, saveCreds } = await useMultiFileAuthState(waAuthDir);

    waSock = makeWASocket({
      auth: state,
      logger: pino({ level: 'silent' }),
    });

    waSock.ev.on('creds.update', saveCreds);

    waSock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        waStatus = 'qr_ready';
        latestQrDataUrl = await QRCode.toDataURL(qr);
        console.log('WhatsApp QR جاهز - افتح /api/otp/qr لمسحه');
        qrcodeTerminal.generate(qr, { small: true });
      }

      if (connection === 'open') {
        isWaReady = true;
        latestQrDataUrl = null;
        waStatus = 'connected';
        console.log('WhatsApp متصل وجاهز ✅');
      } else if (connection === 'close') {
        isWaReady = false;
        waStatus = 'disconnected';
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        if (shouldReconnect) {
          setTimeout(initWhatsApp, 3000);
        } else {
          waStatus = 'logged_out';
          console.log('تم تسجيل الخروج من WhatsApp؛ احذف wa_auth_info لإعادة الربط');
        }
      }
    });
  } catch (err) {
    waStatus = 'error';
    console.error('WhatsApp init error:', err.message);
  }
}

initWhatsApp();

// === Models ===
const postSchema = new mongoose.Schema({
  text: { type: String, default: '' },
  user: { type: String, default: '@user' },
  userName: { type: String, default: 'مستخدم' },
  city: { type: String, default: 'السودان' },
  videoUrl: { type: String, required: true },
  likes: { type: Number, default: 0 },
  comments: [
    {
      id: String,
      handle: String,
      text: String,
      likes: { type: Number, default: 0 },
      replies: [
        {
          id: String,
          handle: String,
          text: String
        }
      ]
    }
  ],
  time: { type: Number, default: Date.now }
});

const userSchema = new mongoose.Schema({
  user: { type: String, unique: true, required: true },
  phone: { type: String, unique: true, sparse: true, index: true },
  passwordHash: { type: String },
  name: String,
  country: String,
  gender: String,
  age: String,
  city: String,
  bio: String,
  pic: String,
  followersNum: { type: Number, default: 0 },
  likesNum: { type: Number, default: 0 }
}, { strict: false });

const followSchema = new mongoose.Schema({
  follower: String,
  following: String,
  time: { type: Number, default: Date.now }
});

const otpSchema = new mongoose.Schema({
  phone: { type: String, required: true, index: true },
  purpose: { type: String, default: 'signup' }, // 'signup' | 'forgot'
  code: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } }
});

const messageStoreSchema = new mongoose.Schema({
  handle: { type: String, unique: true, required: true },
  chats: { type: mongoose.Schema.Types.Mixed, default: {} }
});

const notifStoreSchema = new mongoose.Schema({
  handle: { type: String, unique: true, required: true },
  list: { type: Array, default: [] }
});

const Post = mongoose.model('Post', postSchema);
const User = mongoose.model('User', userSchema);
const Follow = mongoose.model('Follow', followSchema);
const OtpCode = mongoose.model('OtpCode', otpSchema);
const MessageStore = mongoose.model('MessageStore', messageStoreSchema);
const NotifStore = mongoose.model('NotifStore', notifStoreSchema);

async function syncFollowersCount(targetHandle) {
  if (!targetHandle) return;
  const count = await Follow.countDocuments({ following: targetHandle });
  await User.updateOne({ user: targetHandle }, { $set: { followersNum: count } });
}

// === Routes ===
app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    message: 'سيرفر سودانا شغال ✅',
    whatsapp: { ready: isWaReady, status: waStatus }
  });
});

// تحويل مختصر لصفحة QR
app.get('/qr', (req, res) => res.redirect('/api/otp/qr'));

// === WhatsApp OTP Routes ===
app.get('/api/otp/qr', (req, res) => {
  if (isWaReady) {
    return res.send('<h3 style="font-family:sans-serif;text-align:center;margin-top:40px">WhatsApp متصل بالفعل ✅</h3>');
  }
  if (!latestQrDataUrl) {
    return res.send(`<h3 style="font-family:sans-serif;text-align:center;margin-top:40px">جاري توليد QR (${waStatus})... حدّث الصفحة بعد ثوانٍ</h3>`);
  }
  res.send(`
    <div style="font-family:sans-serif;text-align:center;margin-top:30px">
      <h2>امسح كود واتساب لربط سودانا</h2>
      <img src="${latestQrDataUrl}" style="width:280px;height:280px" />
      <p>الحالة: ${waStatus}</p>
    </div>
  `);
});

app.post('/api/otp/send', async (req, res) => {
  try {
    if (!isWaReady || !waSock) {
      return res.status(503).json({ error: 'جلسة واتساب غير متصلة بعد', waStatus });
    }

    const phone = normalizePhone(req.body.phone);
    const purpose = req.body.purpose === 'forgot' ? 'forgot' : 'signup';

    if (!phone || phone.length < 10) {
      return res.status(400).json({ error: 'رقم الهاتف غير صحيح' });
    }

    if (purpose === 'forgot') {
      const existing = await User.findOne({ phone });
      if (!existing) {
        return res.status(404).json({ error: 'لا يوجد حساب مسجل بهذا الرقم' });
      }
    }

    // التحقق من وجود الرقم على واتساب (إن كانت الدالة متاحة في النسخة)
    let jid = `${phone}@s.whatsapp.net`;
    if (typeof waSock.onWhatsApp === 'function') {
      const check = await waSock.onWhatsApp(phone);
      if (!Array.isArray(check) || !check[0] || !check[0].exists) {
        return res.status(400).json({ error: 'هذا الرقم غير مسجل في واتساب' });
      }
      jid = check[0].jid || jid;
    }

    const code = String(Math.floor(100000 + Math.random() * 900000));
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

    await OtpCode.findOneAndUpdate(
      { phone, purpose },
      { $set: { phone, purpose, code, attempts: 0, expiresAt } },
      { upsert: true, new: true }
    );

    await waSock.sendMessage(jid, {
      text: `كود تأكيد حسابك في سودانا: ${code}\nصالح لمدة 5 دقائق. لا تشاركه مع أي شخص.`
    });

    res.json({ ok: true, message: 'تم إرسال رمز التحقق عبر واتساب' });
  } catch (err) {
    console.error('whatsapp otp send error:', err);
    res.status(500).json({ error: 'فشل إرسال رمز التحقق عبر واتساب' });
  }
});

app.post('/api/otp/verify', async (req, res) => {
  try {
    const phone = normalizePhone(req.body.phone);
    const code = String(req.body.code || '').trim();
    const purpose = req.body.purpose === 'forgot' ? 'forgot' : 'signup';

    if (!phone || !code) {
      return res.status(400).json({ error: 'رقم الهاتف ورمز التحقق مطلوبان' });
    }

    const record = await OtpCode.findOne({ phone, purpose });
    if (!record) {
      return res.status(400).json({ error: 'لا يوجد رمز مرسل لهذا الرقم' });
    }
    if (Date.now() > new Date(record.expiresAt).getTime()) {
      await OtpCode.deleteOne({ _id: record._id });
      return res.status(400).json({ error: 'انتهت صلاحية الرمز، أعد الإرسال' });
    }
    if (record.attempts >= 5) {
      await OtpCode.deleteOne({ _id: record._id });
      return res.status(429).json({ error: 'تجاوزت الحد المسموح للمحاولات' });
    }

    if (record.code !== code) {
      await OtpCode.updateOne({ _id: record._id }, { $inc: { attempts: 1 } });
      return res.status(400).json({ error: 'رمز التحقق غير صحيح' });
    }

    res.json({ ok: true, verified: true });
  } catch (err) {
    console.error('whatsapp otp verify error:', err);
    res.status(500).json({ error: 'فشل التحقق من الرمز' });
  }
});

// === Auth Routes (WhatsApp OTP - إلزامي) ===
app.post('/api/auth/signup', async (req, res) => {
  try {
    const phone = normalizePhone(req.body.phone);
    const password = String(req.body.password || '');
    const code = String(req.body.code || '').trim();
    const name = String(req.body.name || '').trim();

    if (!phone || !password || !name) {
      return res.status(400).json({ error: 'الاسم ورقم الهاتف وكلمة السر مطلوبة' });
    }

    if (!code) {
      return res.status(400).json({ error: 'رمز التحقق (OTP) مطلوب لإتمام التسجيل' });
    }

    const record = await OtpCode.findOne({ phone, purpose: 'signup' });
    if (!record || record.code !== code || Date.now() > new Date(record.expiresAt).getTime()) {
      return res.status(400).json({ error: 'رمز التحقق غير صحيح أو منتهي الصلاحية' });
    }
    await OtpCode.deleteOne({ _id: record._id });

    const existsByPhone = await User.findOne({ phone });
    if (existsByPhone) {
      return res.status(409).json({ error: 'هذا الرقم مسجل مسبقاً، قم بتسجيل الدخول' });
    }

    let handle = makeHandle(phone, name);
    const existsByHandle = await User.findOne({ user: handle });
    if (existsByHandle) {
      handle = handle + '_' + Math.floor(10 + Math.random() * 89);
    }

    const created = await User.create({
      user: handle,
      phone,
      passwordHash: hashPassword(password),
      name,
      country: req.body.country || 'السودان',
      gender: req.body.gender || '',
      age: req.body.age || '',
      city: req.body.city || 'السودان',
      bio: '',
      pic: '',
      followersNum: 0,
      likesNum: 0
    });

    const safeUser = created.toObject();
    delete safeUser.passwordHash;
    res.status(201).json({ ok: true, user: safeUser });
  } catch (err) {
    console.error('signup error:', err);
    res.status(500).json({ error: 'فشل إنشاء الحساب' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const phone = normalizePhone(req.body.phone);
    const password = String(req.body.password || '');

    if (!phone || !password) {
      return res.status(400).json({ error: 'رقم الهاتف وكلمة السر مطلوبان' });
    }

    const found = await User.findOne({ phone });
    if (!found || !found.passwordHash || found.passwordHash !== hashPassword(password)) {
      return res.status(401).json({ error: 'رقم الهاتف أو كلمة السر غير صحيحة' });
    }

    const safeUser = found.toObject();
    delete safeUser.passwordHash;
    res.json({ ok: true, user: safeUser });
  } catch (err) {
    res.status(500).json({ error: 'فشل تسجيل الدخول' });
  }
});

app.post('/api/auth/reset-password', async (req, res) => {
  try {
    const phone = normalizePhone(req.body.phone);
    const code = String(req.body.code || '').trim();
    const newPassword = String(req.body.newPassword || '');

    if (!phone || !newPassword) {
      return res.status(400).json({ error: 'رقم الهاتف وكلمة السر الجديدة مطلوبة' });
    }

    if (!code) {
      return res.status(400).json({ error: 'رمز التحقق (OTP) مطلوب لإعادة تعيين كلمة السر' });
    }

    const record = await OtpCode.findOne({ phone, purpose: 'forgot' });
    if (!record || record.code !== code || Date.now() > new Date(record.expiresAt).getTime()) {
      return res.status(400).json({ error: 'رمز التحقق غير صحيح أو منتهي الصلاحية' });
    }
    await OtpCode.deleteOne({ _id: record._id });

    const updated = await User.findOneAndUpdate(
      { phone },
      { $set: { passwordHash: hashPassword(newPassword) } },
      { new: true }
    );

    if (!updated) {
      return res.status(404).json({ error: 'الحساب غير موجود' });
    }

    res.json({ ok: true, message: 'تم تحديث كلمة السر بنجاح' });
  } catch (err) {
    res.status(500).json({ error: 'فشل تحديث كلمة السر' });
  }
});

// === Posts Routes ===
app.get('/api/posts', async (req, res) => {
  try {
    const posts = await Post.find().sort({ time: -1 });
    res.json(posts);
  } catch (err) {
    res.status(500).json({ error: 'خطأ في جلب الفيديوهات' });
  }
});

app.post('/api/posts', (req, res) => {
  upload.single('video')(req, res, async (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || 'خطأ في رفع الفيديو' });
    }
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'لم يتم إرسال ملف فيديو' });
      }

      const baseUrl = `${req.protocol}://${req.get('host')}`;
      const videoUrl = `${baseUrl}/uploads/${req.file.filename}`;

      const newPost = await Post.create({
        text: req.body.text || 'فيديو جديد',
        user: req.body.user || '@user',
        userName: req.body.userName || req.body.user || 'مستخدم',
        city: req.body.city || 'السودان',
        videoUrl,
        time: Date.now()
      });

      res.status(201).json({ post: newPost });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: 'فشل حفظ الفيديو' });
    }
  });
});

app.delete('/api/posts/:id', async (req, res) => {
  try {
    const post = await Post.findByIdAndDelete(req.params.id);
    if (!post) return res.status(404).json({ error: 'الفيديو غير موجود' });

    if (post.videoUrl && post.videoUrl.includes('/uploads/')) {
      const fileName = post.videoUrl.split('/uploads/')[1];
      const filePath = path.join(uploadDir, fileName);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }

    res.json({ deleted: true });
  } catch (err) {
    res.status(500).json({ error: 'فشل حذف الفيديو' });
  }
});

app.post('/api/posts/:id/like', async (req, res) => {
  try {
    const delta = req.body.liked ? 1 : -1;
    const post = await Post.findByIdAndUpdate(
      req.params.id,
      { $inc: { likes: delta } },
      { new: true }
    );
    if (!post) return res.status(404).json({ error: 'الفيديو غير موجود' });
    if (post.likes < 0) {
      post.likes = 0;
      await post.save();
    }
    res.json({ likes: post.likes });
  } catch (err) {
    res.status(500).json({ error: 'فشل تحديث اللايك' });
  }
});

app.post('/api/posts/:id/comment', async (req, res) => {
  try {
    const comment = {
      id: req.body.id || ('c_' + Date.now()),
      handle: req.body.handle || '@user',
      text: req.body.text || '',
      likes: 0,
      replies: []
    };
    const post = await Post.findByIdAndUpdate(
      req.params.id,
      { $push: { comments: { $each: [comment], $position: 0 } } },
      { new: true }
    );
    if (!post) return res.status(404).json({ error: 'الفيديو غير موجود' });
    res.status(201).json({ comment, comments: post.comments });
  } catch (err) {
    res.status(500).json({ error: 'فشل إضافة التعليق' });
  }
});

app.post('/api/posts/:id/comment/:commentId/reply', async (req, res) => {
  try {
    const reply = {
      id: req.body.id || ('r_' + Date.now()),
      handle: req.body.handle || '@user',
      text: req.body.text || ''
    };
    const post = await Post.findOneAndUpdate(
      { _id: req.params.id, 'comments.id': req.params.commentId },
      { $push: { 'comments.$.replies': reply } },
      { new: true }
    );
    if (!post) return res.status(404).json({ error: 'الفيديو أو التعليق غير موجود' });
    res.status(201).json({ reply, comments: post.comments });
  } catch (err) {
    res.status(500).json({ error: 'فشل إضافة الرد' });
  }
});

// === Users & Follow Routes ===
app.get('/api/users', async (req, res) => {
  try {
    const users = await User.find({}, { passwordHash: 0 });
    res.json(users);
  } catch (err) {
    res.status(500).json({ error: 'فشل جلب المستخدمين' });
  }
});

app.post('/api/users', async (req, res) => {
  try {
    if (!req.body.user) return res.status(400).json({ error: 'user مطلوب' });
    const safeBody = { ...req.body };
    delete safeBody.passwordHash;
    const updated = await User.findOneAndUpdate(
      { user: req.body.user },
      { $set: safeBody },
      { upsert: true, new: true, projection: { passwordHash: 0 } }
    );
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: 'فشل حفظ المستخدم' });
  }
});

app.post('/api/follow', async (req, res) => {
  try {
    const { follower, following, follow } = req.body;
    if (!follower || !following) return res.status(400).json({ error: 'بيانات ناقصة' });

    if (follow) {
      await Follow.updateOne(
        { follower, following },
        { $set: { follower, following, time: Date.now() } },
        { upsert: true }
      );
    } else {
      await Follow.deleteOne({ follower, following });
    }
    await syncFollowersCount(following);
    res.json({ ok: true, following: !!follow });
  } catch (err) {
    res.status(500).json({ error: 'فشل تحديث المتابعة' });
  }
});

app.post('/api/follows', async (req, res) => {
  try {
    const { handle, follows } = req.body;
    if (!handle || !follows || typeof follows !== 'object') {
      return res.status(400).json({ error: 'بيانات المتابعة غير مكتملة' });
    }
    const oldRows = await Follow.find({ follower: handle });
    const affected = new Set(oldRows.map(r => r.following));

    await Follow.deleteMany({ follower: handle });
    const docs = Object.keys(follows)
      .filter(k => follows[k])
      .map(following => {
        affected.add(following);
        return { follower: handle, following, time: Date.now() };
      });
    if (docs.length) await Follow.insertMany(docs);

    for (const target of affected) {
      await syncFollowersCount(target);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'فشل حفظ المتابعات' });
  }
});

app.get('/api/followers', async (req, res) => {
  try {
    const handle = req.query.handle;
    if (!handle) return res.status(400).json({ error: 'handle مطلوب' });
    const rows = await Follow.find({ following: handle });
    res.json({ followers: rows.map(r => r.follower) });
  } catch (err) {
    res.status(500).json({ error: 'فشل جلب المتابعين' });
  }
});

// === Messages & Notifications Sync Routes ===
app.get('/api/messages', async (req, res) => {
  try {
    const handle = req.query.handle;
    if (!handle) return res.status(400).json({ error: 'handle مطلوب' });
    const doc = await MessageStore.findOne({ handle });
    res.json(doc ? doc.chats : {});
  } catch (err) {
    res.status(500).json({ error: 'فشل جلب الرسائل' });
  }
});

app.post('/api/messages', async (req, res) => {
  try {
    const { handle, chats } = req.body;
    if (!handle) return res.status(400).json({ error: 'handle مطلوب' });
    await MessageStore.findOneAndUpdate(
      { handle },
      { $set: { handle, chats: chats || {} } },
      { upsert: true }
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'فشل حفظ الرسائل' });
  }
});

app.get('/api/notifications', async (req, res) => {
  try {
    const handle = req.query.handle;
    if (!handle) return res.status(400).json({ error: 'handle مطلوب' });
    const doc = await NotifStore.findOne({ handle });
    res.json({ list: doc ? doc.list : [] });
  } catch (err) {
    res.status(500).json({ error: 'فشل جلب الإشعارات' });
  }
});

app.post('/api/notifications', async (req, res) => {
  try {
    const { handle, list } = req.body;

    // دعم صيغة profile.html (إرسال إشعار مفرد)
    if (!list && req.body && (req.body.text || req.body.type)) {
      const targetHandle = req.body.videoOwner || req.body.target || handle;
      if (!targetHandle) return res.status(400).json({ error: 'handle مطلوب' });
      const doc = await NotifStore.findOneAndUpdate(
        { handle: targetHandle },
        { $push: { list: { $each: [req.body], $position: 0, $slice: 50 } } },
        { upsert: true, new: true }
      );
      return res.json({ ok: true, list: doc.list });
    }

    if (!handle) return res.status(400).json({ error: 'handle مطلوب' });
    if (Array.isArray(list)) {
      await NotifStore.findOneAndUpdate(
        { handle },
        { $set: { handle, list: list.slice(0, 50) } },
        { upsert: true }
      );
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'فشل حفظ الإشعارات' });
  }
});

app.listen(PORT, () => {
  console.log(`السيرفر شغال على المنفذ ${PORT} 🚀`);
});
