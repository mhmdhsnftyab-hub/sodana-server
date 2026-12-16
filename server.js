// server.js - سيرفر سودانا
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const mongoose = require('mongoose');
const connectDB = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

connectDB();

// السماح للمتصفح بالاتصال بالسيرفر
app.use(cors());
app.use(express.json());

// مجلد لحفظ الفيديوهات المرفوعة
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}
app.use('/uploads', express.static(uploadDir));

// إعداد multer لرفع الفيديوهات
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const ext = path.extname(file.originalname) || '.mp4';
    cb(null, 'vid_' + Date.now() + '_' + Math.round(Math.random() * 1e6) + ext);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 100 * 1024 * 1024 } // حد 100 ميجابايت
});

function hashPassword(password) {
  return crypto.createHash('sha256').update(String(password)).digest('hex');
}

function makeHandle(email, name) {
  const base = (String(email || '').split('@')[0] || String(name || 'user'))
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, 18);
  return '@' + (base || ('sodana_' + Math.floor(1000 + Math.random() * 9000)));
}

async function sendOtpEmailViaAppsScript(toEmail, subject, html) {
  const scriptUrl = process.env.APPS_SCRIPT_URL;
  if (!scriptUrl) {
    throw new Error('إعدادات البريد الإلكتروني (APPS_SCRIPT_URL) غير مضافة في السيرفر');
  }

  const response = await fetch(scriptUrl, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({
      to: toEmail,
      subject,
      html
    })
  });

  const text = await response.text();

  if (text.trim().startsWith('<!DOCTYPE') || text.trim().startsWith('<html')) {
    throw new Error('Apps Script رفض الوصول: تأكد من نشر السكربت كـ Web app بصلاحية Anyone');
  }

  let data = {};
  try {
    data = JSON.parse(text);
  } catch (_) {
    throw new Error(`رد غير متوقع من Apps Script: ${text.slice(0, 120)}`);
  }

  if (!response.ok || data.ok === false) {
    throw new Error(data.error || 'فشل إرسال رمز التحقق للبريد');
  }
}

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
  email: { type: String, index: true, sparse: true },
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
  email: { type: String, required: true, index: true },
  purpose: { type: String, required: true }, // 'signup' | 'forgot'
  code: { type: String, required: true },
  expiresAt: { type: Number, required: true }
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

// === Routes ===
app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'سيرفر سودانا شغال ✅' });
});

// === Auth & Verification Routes ===
app.post('/api/auth/send-code', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const purpose = req.body.purpose === 'forgot' ? 'forgot' : 'signup';
    if (!email) {
      return res.status(400).json({ error: 'البريد الإلكتروني مطلوب' });
    }

    if (purpose === 'forgot') {
      const existing = await User.findOne({ email });
      if (!existing) {
        return res.status(404).json({ error: 'لا يوجد حساب مسجل بهذا البريد' });
      }
    }

    const code = String(Math.floor(100000 + Math.random() * 900000));
    const expiresAt = Date.now() + 10 * 60 * 1000; // 10 دقائق

    await OtpCode.findOneAndUpdate(
      { email, purpose },
      { $set: { code, expiresAt } },
      { upsert: true, new: true }
    );

    if (!process.env.APPS_SCRIPT_URL) {
      return res.status(500).json({ error: 'إعدادات البريد الإلكتروني (APPS_SCRIPT_URL) غير مضافة في السيرفر' });
    }

    const subject = purpose === 'forgot'
      ? 'رمز استعادة كلمة السر - سودانا'
      : 'رمز تأكيد الحساب - سودانا';

    const html = `
      <div dir="rtl" style="font-family:sans-serif;line-height:1.7">
        <h2>تطبيق سودانا 🇸🇩</h2>
        <p>${purpose === 'forgot' ? 'رمز استعادة كلمة السر هو:' : 'رمز تأكيد إنشاء الحساب هو:'}</p>
        <div style="font-size:28px;font-weight:bold;letter-spacing:6px;background:#f4f6f5;padding:12px 20px;display:inline-block;border-radius:10px;">${code}</div>
        <p style="color:#666;font-size:13px;">الرمز صالح لمدة 10 دقائق.</p>
      </div>
    `;

    await sendOtpEmailViaAppsScript(email, subject, html);

    res.json({ ok: true, message: 'تم إرسال رمز التحقق إلى بريدك' });
  } catch (err) {
    console.error('send-code error:', err);
    res.status(500).json({ error: err.message || 'فشل إرسال رمز التحقق للبريد' });
  }
});

app.post('/api/auth/verify-code', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const code = String(req.body.code || '').trim();
    const purpose = req.body.purpose === 'forgot' ? 'forgot' : 'signup';

    const record = await OtpCode.findOne({ email, purpose });
    if (!record || record.code !== code) {
      return res.status(400).json({ error: 'رمز التحقق غير صحيح' });
    }
    if (Date.now() > record.expiresAt) {
      return res.status(400).json({ error: 'انتهت صلاحية رمز التحقق، أعد الإرسال' });
    }

    res.json({ ok: true, verified: true });
  } catch (err) {
    res.status(500).json({ error: 'فشل التحقق من الرمز' });
  }
});

app.post('/api/auth/signup', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const code = String(req.body.code || '').trim();
    const name = String(req.body.name || '').trim();

    if (!email || !password || !name) {
      return res.status(400).json({ error: 'الاسم والبريد وكلمة السر مطلوبة' });
    }

    if (code) {
      const record = await OtpCode.findOne({ email, purpose: 'signup' });
      if (!record || record.code !== code || Date.now() > record.expiresAt) {
        return res.status(400).json({ error: 'رمز التحقق غير صحيح أو منتهي الصلاحية' });
      }
      await OtpCode.deleteOne({ _id: record._id });
    }

    const existsByEmail = await User.findOne({ email });
    if (existsByEmail) {
      return res.status(409).json({ error: 'هذا البريد مسجل مسبقاً، قم بتسجيل الدخول' });
    }

    let handle = makeHandle(email, name);
    const existsByHandle = await User.findOne({ user: handle });
    if (existsByHandle) {
      handle = handle + '_' + Math.floor(10 + Math.random() * 89);
    }

    const created = await User.create({
      user: handle,
      email,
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
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    if (!email || !password) {
      return res.status(400).json({ error: 'البريد وكلمة السر مطلوبان' });
    }

    const found = await User.findOne({ email });
    if (!found || !found.passwordHash || found.passwordHash !== hashPassword(password)) {
      return res.status(401).json({ error: 'البريد الإلكتروني أو كلمة السر غير صحيحة' });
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
    const email = String(req.body.email || '').trim().toLowerCase();
    const code = String(req.body.code || '').trim();
    const newPassword = String(req.body.newPassword || '');

    if (!email || !newPassword) {
      return res.status(400).json({ error: 'البريد وكلمة السر الجديدة مطلوبة' });
    }

    if (code) {
      const record = await OtpCode.findOne({ email, purpose: 'forgot' });
      if (!record || record.code !== code || Date.now() > record.expiresAt) {
        return res.status(400).json({ error: 'رمز التحقق غير صحيح أو منتهي الصلاحية' });
      }
      await OtpCode.deleteOne({ _id: record._id });
    }

    const updated = await User.findOneAndUpdate(
      { email },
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

app.post('/api/posts', upload.single('video'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'لم يتم إرسال ملف فيديو' });
    }

    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const videoUrl = `${baseUrl}/uploads/${req.file.filename}`;

    const newPost = await Post.create({
      text: req.body.text || 'فيديو جديد',
      user: req.body.user || '@murtada',
      userName: req.body.userName || req.body.user || 'مستخدم',
      city: req.body.city || 'السودان',
      videoUrl,
      time: Date.now()
    });

    res.status(201).json({ post: newPost });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'فشل حفظ الفيديو' });
  }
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
    res.json({ likes: Math.max(0, post.likes) });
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
    await Follow.deleteMany({ follower: handle });
    const docs = Object.keys(follows)
      .filter(k => follows[k])
      .map(following => ({ follower: handle, following, time: Date.now() }));
    if (docs.length) await Follow.insertMany(docs);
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
    if (!handle) return res.status(400).json({ error: 'handle مطلوب' });
    if (Array.isArray(list)) {
      await NotifStore.findOneAndUpdate(
        { handle },
        { $set: { handle, list } },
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
