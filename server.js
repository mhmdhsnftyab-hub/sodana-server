// server.js - سيرفر سودانا
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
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
  name: String,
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

const Post = mongoose.model('Post', postSchema);
const User = mongoose.model('User', userSchema);
const Follow = mongoose.model('Follow', followSchema);

// === Routes ===
app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'سيرفر سودانا شغال ✅' });
});

// جلب كل الفيديوهات من الأحدث للأقدم
app.get('/api/posts', async (req, res) => {
  try {
    const posts = await Post.find().sort({ time: -1 });
    res.json(posts);
  } catch (err) {
    res.status(500).json({ error: 'خطأ في جلب الفيديوهات' });
  }
});

// نشر فيديو جديد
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

// حذف فيديو
app.delete('/api/posts/:id', async (req, res) => {
  try {
    const post = await Post.findByIdAndDelete(req.params.id);
    if (!post) return res.status(404).json({ error: 'الفيديو غير موجود' });

    // محاولة حذف الملف من مجلد uploads لو كان محلياً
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

// لايك / إلغاء لايك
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

// إضافة تعليق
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

// حفظ / تحديث بيانات مستخدم
app.post('/api/users', async (req, res) => {
  try {
    if (!req.body.user) return res.status(400).json({ error: 'user مطلوب' });
    const updated = await User.findOneAndUpdate(
      { user: req.body.user },
      { $set: req.body },
      { upsert: true, new: true }
    );
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: 'فشل حفظ المستخدم' });
  }
});

// متابعة / إلغاء متابعة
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

app.listen(PORT, () => {
  console.log(`السيرفر شغال على المنفذ ${PORT} 🚀`);
});
