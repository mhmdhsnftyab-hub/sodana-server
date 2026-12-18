// db.js - ملف الاتصال بـ MongoDB
const mongoose = require('mongoose');

const MONGO_URL = process.env.MONGO_URL;

async function connectDB() {
  if (!MONGO_URL) {
    console.error("فشل الاتصال: متغير البيئة MONGO_URL غير مضبوط");
    process.exit(1);
  }

  try {
    await mongoose.connect(MONGO_URL);
    console.log("تم الاتصال بقاعدة البيانات ✅");
  } catch (err) {
    console.error("فشل الاتصال:", err);
    process.exit(1);
  }
}

module.exports = connectDB;
