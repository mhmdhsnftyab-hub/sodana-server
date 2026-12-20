// server.js - سيرفر سودانا (تحقق OTP بالبريد الإلكتروني + تخزين دائم للفيديوهات على MongoDB GridFS)
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { GridFSBucket, ObjectId } = require('mongodb');
const connectDB = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

connectDB();

let videoBucket = null;
mongoose.connection.once('open', () => {
  videoBucket = new GridFSBucket(mongoose.connection.db, {
    bucketName: 'videos'
  });
  console.log('GridFS videos bucket جاهز ✅');
});

app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// مجلد محلي احتياطي للتوافق مع روابط قديمة فقط (غير دائم على Render المجاني)
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}
app.use('/uploads', express.static(uploadDir));

// إعداد multer في الذاكرة لرفع الفيديوهات إلى GridFS (حد 25MB لحماية ذاكرة Render)
const allowedVideoExts = ['.mp4', '.webm', '.mov', '.mkv', '.avi', '.3gp', '.m4v'];
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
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

function sanitizeEmail(email) {
  return String(email || '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trim()
    .toLowerCase();
}

function normalizeEmail(email) {
  return sanitizeEmail(email);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeEmail(email));
}

function makeHandle(email, name) {
  const cleanEmail = normalizeEmail(email);
  if (cleanEmail) {
    const localPart = cleanEmail.split('@')[0].replace(/[^a-z0-9_]/g, '').slice(0, 12);
    if (localPart) return '@sd_' + localPart;
  }
  const base = String(name || 'user')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, 14);
  return '@' + (base || ('sodana_' + Math.floor(1000 + Math.random() * 9000)));
}

// === Email OTP (Google Apps Script Webhook) ===
async function sendEmailOtp({ to, otp, subject, body }) {
  const cleanTo = sanitizeEmail(to);
  const url = String(process.env.EMAIL_WEBHOOK_URL || '').trim();
  if (!url) {
    throw new Error('EMAIL_WEBHOOK_URL غير مضبوط في متغيرات البيئة');
  }

  const res = await fetch(url, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      to: cleanTo,
      email: cleanTo,
      otp: String(otp).trim(),
      code: String(otp).trim(),
      subject,
      body,
      secret: process.env.EMAIL_WEBHOOK_SECRET || ''
    })
  });

  const rawText = await res.text();
  let data = {};
  try {
    data = JSON.parse(rawText);
  } catch (_) {
    throw new Error(`Webhook returned non-JSON (status ${res.status}): ${rawText.slice(0, 160)}`);
  }

  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `Webhook failed with status ${res.status}`);
  }
}

// === Models ===
const postSchema = new mongoose.Schema({
  text: { type: String, default: '' },
  user: { type: String, default: '@user' },
  userName: { type: String, default: 'مستخدم' },
  city: { type: String, default: 'السودان' },
  videoUrl: { type: String, required: true },
  videoFileId: { type: String, default: '' },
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
  email: { type: String, unique: true, sparse: true, index: true },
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
  purpose: { type: String, default: 'signup' },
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
    otpChannel: 'email',
    emailConfigured: Boolean(String(process.env.EMAIL_WEBHOOK_URL || '').trim()),
    storageProvider: videoBucket ? 'gridfs' : 'initializing'
  });
});

// بث الفيديو من GridFS مع دعم Range
app.get('/api/videos/:id', async (req, res) => {
  try {
    if (!videoBucket) return res.status(503).send('Storage not ready');
    if (!ObjectId.isValid(req.params.id)) return res.status(400).send('Invalid video id');

    const _id = new ObjectId(req.params.id);
    const files = await mongoose.connection.db
      .collection('videos.files')
      .find({ _id })
      .toArray();

    if (!files.length) return res.status(404).send('Video not found');

    const file = files[0];
    const fileSize = file.length;
    const contentType = file.contentType || 'video/mp4';
    const range = req.headers.range;

    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;

      if (start >= fileSize || end >= fileSize) {
        return res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
      }

      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': contentType
      });

      videoBucket.openDownloadStream(_id, { start, end: end + 1 }).pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Length': fileSize,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes'
      });
      videoBucket.openDownloadStream(_id).pipe(res);
    }
  } catch (err) {
    console.error('gridfs stream error:', err);
    res.status(500).send('Error streaming video');
  }
});

// === Email OTP Routes ===
app.post('/api/otp/send', async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const purpose = req.body.purpose === 'forgot' ? 'forgot' : 'signup';

    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'البريد الإلكتروني غير صحيح' });
    }

    if (purpose === 'forgot') {
      const existing = await User.findOne({ email });
      if (!existing) {
        return res.status(404).json({ error: 'لا يوجد حساب مسجل بهذا البريد الإلكتروني' });
      }
    } else {
      const existsByEmail = await User.findOne({ email });
      if (existsByEmail) {
        return res.status(409).json({ error: 'هذا البريد الإلكتروني مسجل مسبقاً' });
      }
    }

    const code = String(Math.floor(100000 + Math.random() * 900000));
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await OtpCode.findOneAndUpdate(
      { email, purpose },
      { $set: { email, purpose, code, attempts: 0, expiresAt } },
      { upsert: true, new: true }
    );

    const subject =
      purpose === 'forgot'
        ? 'استعادة كلمة السر - سودانا (Sodana)'
        : 'تأكيد إنشاء الحساب - سودانا (Sodana)';

    const body =
      `مرحباً بك في سودانا،\n\n` +
      `رمز التحقق الخاص بك هو: ${code}\n` +
      `صالح لمدة 10 دقائق. لا تشاركه مع أي شخص.`;

    await sendEmailOtp({ to: email, otp: code, subject, body });

    res.json({ ok: true, message: 'تم إرسال رمز التحقق إلى بريدك الإلكتروني' });
  } catch (err) {
    console.error('email otp send error:', err);
    res.status(500).json({ error: err.message || 'فشل إرسال رمز التحقق عبر البريد الإلكتروني' });
  }
});

app.post('/api/otp/verify', async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const code = String(req.body.code || '').trim();
    const purpose = req.body.purpose === 'forgot' ? 'forgot' : 'signup';

    if (!isValidEmail(email) || !code) {
      return res.status(400).json({ error: 'البريد الإلكتروني ورمز التحقق مطلوبان' });
    }

    const record = await OtpCode.findOne({ email, purpose });
    if (!record) {
      return res.status(400).json({ error: 'لا يوجد رمز مرسل لهذا البريد' });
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
    console.error('email otp verify error:', err);
    res.status(500).json({ error: 'فشل التحقق من الرمز' });
  }
});

// === Auth Routes (Email OTP - إلزامي) ===
app.post('/api/auth/signup', async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const password = String(req.body.password || '');
    const code = String(req.body.code || '').trim();
    const name = String(req.body.name || '').trim();

    if (!isValidEmail(email) || !password || !name) {
      return res.status(400).json({ error: 'الاسم والبريد الإلكتروني وكلمة السر مطلوبة' });
    }

    if (!code) {
      return res.status(400).json({ error: 'رمز التحقق (OTP) مطلوب لإتمام التسجيل' });
    }

    const record = await OtpCode.findOne({ email, purpose: 'signup' });
    if (!record || record.code !== code || Date.now() > new Date(record.expiresAt).getTime()) {
      return res.status(400).json({ error: 'رمز التحقق غير صحيح أو منتهي الصلاحية' });
    }
    await OtpCode.deleteOne({ _id: record._id });

    const existsByEmail = await User.findOne({ email });
    if (existsByEmail) {
      return res.status(409).json({ error: 'هذا البريد الإلكتروني مسجل مسبقاً' });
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
    const email = normalizeEmail(req.body.email);
    const password = String(req.body.password || '');

    if (!isValidEmail(email) || !password) {
      return res.status(400).json({ error: 'البريد الإلكتروني وكلمة السر مطلوبان' });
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
    const email = normalizeEmail(req.body.email);
    const code = String(req.body.code || '').trim();
    const newPassword = String(req.body.newPassword || '');

    if (!isValidEmail(email) || !newPassword) {
      return res.status(400).json({ error: 'البريد الإلكتروني وكلمة السر الجديدة مطلوبان' });
    }

    if (!code) {
      return res.status(400).json({ error: 'رمز التحقق (OTP) مطلوب لإعادة تعيين كلمة السر' });
    }

    const record = await OtpCode.findOne({ email, purpose: 'forgot' });
    if (!record || record.code !== code || Date.now() > new Date(record.expiresAt).getTime()) {
      return res.status(400).json({ error: 'رمز التحقق غير صحيح أو منتهي الصلاحية' });
    }
    await OtpCode.deleteOne({ _id: record._id });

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

app.post('/api/posts', (req, res) => {
  upload.single('video')(req, res, async (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || 'خطأ في رفع الفيديو' });
    }
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'لم يتم إرسال ملف فيديو' });
      }
      if (!videoBucket) {
        return res.status(503).json({ error: 'قاعدة البيانات غير جاهزة بعد' });
      }

      const ext = path.extname(req.file.originalname || '').toLowerCase() || '.mp4';
      const filename = `vid_${Date.now()}_${Math.round(Math.random() * 1e6)}${ext}`;

      const fileId = await new Promise((resolve, reject) => {
        const uploadStream = videoBucket.openUploadStream(filename, {
          contentType: req.file.mimetype || 'video/mp4'
        });
        uploadStream.on('error', reject);
        uploadStream.on('finish', () => resolve(uploadStream.id));
        uploadStream.end(req.file.buffer);
      });

      const baseUrl = `${req.protocol}://${req.get('host')}`;
      const videoUrl = `${baseUrl}/api/videos/${fileId}`;

      const newPost = await Post.create({
        text: req.body.text || 'فيديو جديد',
        user: req.body.user || '@user',
        userName: req.body.userName || req.body.user || 'مستخدم',
        city: req.body.city || 'السودان',
        videoUrl,
        videoFileId: String(fileId),
        time: Date.now()
      });

      res.status(201).json({ post: newPost });
    } catch (e) {
      console.error('gridfs upload error:', e);
      res.status(500).json({ error: e.message || 'فشل حفظ الفيديو في GridFS' });
    }
  });
});

app.delete('/api/posts/:id', async (req, res) => {
  try {
    const post = await Post.findByIdAndDelete(req.params.id);
    if (!post) return res.status(404).json({ error: 'الفيديو غير موجود' });

    if (videoBucket && post.videoFileId && ObjectId.isValid(post.videoFileId)) {
      try {
        await videoBucket.delete(new ObjectId(post.videoFileId));
      } catch (e) {
        console.warn('gridfs delete warning:', e.message);
      }
    }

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
